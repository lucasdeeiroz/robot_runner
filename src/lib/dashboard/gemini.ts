
interface GeminiResponsePart {
    text?: string;
    thought?: boolean;
}

interface GeminiResponse {
    candidates?: {
        content?: {
            parts?: GeminiResponsePart[];
        };
        finishReason?: string;
        safetyRatings?: unknown[];
    }[];
    usageMetadata?: {
        promptTokenCount?: number;
        candidatesTokenCount?: number;
        totalTokenCount?: number;
        thoughtsTokenCount?: number;
    };
    error?: {
        code?: number;
        message?: string;
        status?: string;
    };
}

export interface GeminiAskOptions {
    temperature?: number;
    maxOutputTokens?: number;
    topP?: number;
    topK?: number;
    responseMimeType?: string;
    responseSchema?: Record<string, unknown>;
    thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
    taskTier?: GeminiTaskTier;
    perModelTimeoutMs?: number;
    onLog?: (msg: string) => void;
}

import { ScreenMap, UIElementMap } from '@/lib/types';
import { withModelRotation } from './aiFallback';
import {
    GeminiTaskTier,
    getGeminiFallbackChain,
    refreshGeminiModelsCatalog,
    resolveActiveGeminiModel,
} from './geminiCatalog';
import { DeepAnalysisContext } from "./historyAnalysisUtils";
import { getExplorationPrompt, formatExistingMaps, getRefinedTestCasesPrompt, getRefinedTraditionalTestCasesPrompt, getRefinedPBIPrompt, getRefinedImprovementPrompt, getRefinedBugPrompt, getRefinedRobotScriptPrompt, getFlowchartLayoutPrompt, getElementNamingPrompt, getScreenTaggingPrompt, getTestHistoryAnalysisPrompt, getExecutionSummaryPrompt, getQAAssistantWrapper, getAutonomousAgentPrompt } from "./prompts";
import { fetch } from '@/lib/platform/http';

export type AIGenerationType = 'test_case' | 'test_case_traditional' | 'pbi' | 'improvement' | 'bug' | 'element_name' | 'robot_script' | 'exploration';

function extractBase64Data(imageBase64: string): { mimeType: string, data: string } {
    const trimmed = imageBase64.trim();
    if (trimmed.includes(',')) {
        const [meta, data] = trimmed.split(',');
        const mimeType = meta.match(/:(.*?);/)?.[1] || 'image/png';
        return { mimeType, data: data.trim() };
    }
    return { mimeType: 'image/png', data: trimmed };
}

/**
 * Robustly parses JSON from a string that might contain markdown backticks or other noise.
 */
function safeParseJson<T>(content: string): T {
    const trimmed = content.trim();
    try {
        return JSON.parse(trimmed);
    } catch (e) {
        const firstBrace = content.indexOf('{');
        const firstBracket = content.indexOf('[');
        const startIndex = (firstBrace !== -1 && firstBracket !== -1)
            ? Math.min(firstBrace, firstBracket)
            : (firstBrace !== -1 ? firstBrace : (firstBracket !== -1 ? firstBracket : -1));

        const lastBrace = content.lastIndexOf('}');
        const lastBracket = content.lastIndexOf(']');
        const endIndex = Math.max(lastBrace, lastBracket);

        if (startIndex !== -1 && endIndex !== -1 && endIndex > startIndex) {
            const jsonString = content.substring(startIndex, endIndex + 1);
            try {
                return JSON.parse(jsonString);
            } catch (e2: any) {
                console.error("[AI] Failed to parse extracted JSON content:", jsonString);
                throw new Error(`Failed to parse extracted JSON: ${e2.message}`);
            }
        }
        console.error("[AI] No valid JSON structure found in content:", content);
        throw e;
    }
}

export async function generateRefinedTestCases(
    requirements: string,
    apiKey: string,
    model: string,
    language: string,
    appMapping?: ScreenMap[] | string,
    generationType: AIGenerationType = 'test_case',
    signal?: AbortSignal,
    customPrompt?: string
): Promise<string> {
    if (!apiKey) {
        throw new Error("Missing Gemini API Key");
    }

    let mappingContext = "";
    if (typeof appMapping === 'string') {
        mappingContext = appMapping;
    } else if (Array.isArray(appMapping) && appMapping.length > 0) {
        mappingContext = "\n\nAPPLICATION MAPPING (Use these element names and types for precision):\n";
        mappingContext += formatExistingMaps(appMapping);
    }

    let promptString = "";
    switch (generationType) {
        case 'test_case': promptString = getRefinedTestCasesPrompt(language, customPrompt); break;
        case 'test_case_traditional': promptString = getRefinedTraditionalTestCasesPrompt(language, customPrompt); break;
        case 'pbi': promptString = getRefinedPBIPrompt(language, customPrompt); break;
        case 'improvement': promptString = getRefinedImprovementPrompt(language, customPrompt); break;
        case 'bug': promptString = getRefinedBugPrompt(language, customPrompt); break;
        case 'robot_script': promptString = getRefinedRobotScriptPrompt(language, customPrompt); break;
    }

    const systemInstruction = getQAAssistantWrapper(promptString, !!appMapping, mappingContext, customPrompt);

    return await askGemini(
        requirements,
        apiKey,
        model,
        systemInstruction,
        undefined,
        signal,
        { temperature: 0.4, maxOutputTokens: 8192 }
    );
}

function extractCandidateText(data: GeminiResponse): string {
    const parts = data.candidates?.[0]?.content?.parts;
    if (!Array.isArray(parts) || parts.length === 0) return '';
    return parts
        .filter((part) => !part.thought && typeof part.text === 'string')
        .map((part) => part.text as string)
        .join('')
        .trim();
}

function createTruncatedError(model: string): Error & { isTruncated: boolean } {
    const err = new Error(`MAX_TOKENS: Response from ${model} was truncated by the output token limit.`) as Error & { isTruncated: boolean };
    err.isTruncated = true;
    return err;
}

/**
 * Generic AI query for Gemini with multi-modal (image) support,
 * thought-safe parsing, dynamic catalog refresh, and quota-aware fallback.
 */
export async function askGemini(
    prompt: string,
    apiKey: string,
    model: string,
    systemInstruction?: string,
    imageBase64?: string, // Data URL format
    signal?: AbortSignal,
    options?: GeminiAskOptions
): Promise<string> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    // Keep the model catalog fresh in the background (6h cache).
    refreshGeminiModelsCatalog(apiKey).catch(() => {
        // Fallback chain handles catalog fetch errors gracefully.
    });

    const parts: Record<string, unknown>[] = [{ text: prompt }];

    if (imageBase64) {
        const { mimeType, data } = extractBase64Data(imageBase64);
        parts.push({
            inline_data: {
                mime_type: mimeType,
                data: data
            }
        });
    }

    const resolvedModel = resolveActiveGeminiModel(model);
    const taskTier: GeminiTaskTier = options?.taskTier ?? 'balanced';
    const modelsOverride = getGeminiFallbackChain(resolvedModel, taskTier);
    const maxOutputTokens = options?.maxOutputTokens ?? 8192;
    const perModelTimeoutMs = options?.perModelTimeoutMs ?? (maxOutputTokens >= 8192 ? 45_000 : 25_000);
    const logCallback = options?.onLog ?? ((msg: string) => console.info(`[Gemini] ${msg}`));

    return withModelRotation(
        'gemini',
        resolvedModel,
        async (currentModel, attemptSignal) => {
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${currentModel}:generateContent`;

            const buildBody = (includeThinkingConfig: boolean, includeResponseSchema: boolean) => {
                const generationConfig: Record<string, unknown> = {
                    temperature: options?.temperature ?? 0.4,
                    maxOutputTokens,
                };
                if (options?.topP !== undefined) generationConfig.topP = options.topP;
                if (options?.topK !== undefined) generationConfig.topK = options.topK;
                if (options?.responseMimeType) {
                    generationConfig.responseMimeType = options.responseMimeType;
                }
                if (includeResponseSchema && options?.responseSchema) {
                    generationConfig.responseSchema = options.responseSchema;
                }
                if (includeThinkingConfig && options?.thinkingLevel && !currentModel.includes('2.5-flash-lite')) {
                    generationConfig.thinkingConfig = {
                        thinkingLevel: options.thinkingLevel,
                    };
                }

                const payload: Record<string, unknown> = {
                    contents: [{ role: 'user', parts }],
                    generationConfig,
                };

                if (systemInstruction) {
                    payload.system_instruction = { parts: [{ text: systemInstruction }] };
                }

                return payload;
            };

            const executeRequest = async (includeThinkingConfig: boolean, includeResponseSchema: boolean) => {
                const response = await fetch(url, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json',
                        'x-goog-api-key': apiKey,
                    },
                    signal: attemptSignal,
                    body: JSON.stringify(buildBody(includeThinkingConfig, includeResponseSchema)),
                });

                if (!response.ok) {
                    const errData = (await response.json().catch(() => ({}))) as { error?: { message?: string } };
                    const errMsg = errData.error?.message || response.statusText || 'Unknown error';
                    const formattedErr = `HTTP ${response.status}: ${errMsg}`;

                    if (response.status === 404 || /no longer available/i.test(errMsg)) {
                        refreshGeminiModelsCatalog(apiKey, true).catch(() => {});
                    }

                    return { ok: false as const, status: response.status, error: formattedErr };
                }

                const data = (await response.json()) as GeminiResponse;
                const finishReason = data.candidates?.[0]?.finishReason;
                if (finishReason === 'MAX_TOKENS') {
                    throw createTruncatedError(currentModel);
                }
                if (finishReason === 'SAFETY') {
                    throw new Error(`SAFETY: Response from ${currentModel} was blocked by safety filters.`);
                }

                const text = extractCandidateText(data);
                if (!text) {
                    throw new Error(`Empty response from Gemini (${currentModel})`);
                }
                return { ok: true as const, text };
            };

            const wantThinking = Boolean(options?.thinkingLevel);
            const wantSchema = Boolean(options?.responseSchema);
            let result = await executeRequest(wantThinking, wantSchema);

            // Some models reject thinkingConfig or strict responseSchema with HTTP 400; retry once without them.
            if (!result.ok && result.status === 400 && (wantThinking || wantSchema)) {
                const errLower = result.error.toLowerCase();
                const dropThinking = wantThinking && (errLower.includes('thinking') || errLower.includes('unknown name'));
                const dropSchema = wantSchema && (errLower.includes('schema') || errLower.includes('responsemimetype'));
                if (dropThinking || dropSchema) {
                    result = await executeRequest(!dropThinking && wantThinking, !dropSchema && wantSchema);
                }
            }

            if (!result.ok) {
                throw new Error(result.error);
            }

            return result.text;
        },
        logCallback,
        {
            modelsOverride,
            signal,
            perModelTimeoutMs,
            maxAttempts: 5,
        }
    );
}

export async function getAvailableModels(apiKey: string): Promise<string[]> {
    if (!apiKey) return [];

    try {
        return await refreshGeminiModelsCatalog(apiKey, true);
    } catch (e) {
        console.error("Failed to fetch Gemini models:", e);
        throw e;
    }
}

export async function suggestElementName(
    elementAttr: Record<string, string>,
    screenName: string,
    apiKey: string,
    model: string,
    language: string,
    appMapping?: ScreenMap[] | string,
    signal?: AbortSignal,
    customPrompt?: string
): Promise<{ name: string; justification: string }> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    let mappingContext = "";
    if (typeof appMapping === 'string') {
        mappingContext = appMapping;
    } else if (Array.isArray(appMapping) && appMapping.length > 0) {
        mappingContext = "\n\nAPPLICATION MAPPING (Context of other screens for naming consistency):\n";
        mappingContext += formatExistingMaps(appMapping);
    }

    const prompt = getElementNamingPrompt(screenName, elementAttr, language, mappingContext, customPrompt);

    let content = "";
    try {
        content = await askGemini(
            prompt,
            apiKey,
            model,
            "You are a professional QA automation naming assistant. Respond ONLY with a valid JSON object.",
            undefined,
            signal,
            {
                temperature: 0.1,
                maxOutputTokens: 2048,
                responseMimeType: "application/json",
                responseSchema: {
                    type: "OBJECT",
                    properties: {
                        name: { type: "STRING" },
                        justification: { type: "STRING" },
                    },
                    required: ["name", "justification"],
                },
                taskTier: "fast",
                thinkingLevel: "minimal",
            }
        );
    } catch (error: any) {
        if (error.message.includes("SAFETY")) {
            throw new Error("AI response blocked by safety filters. Try a different element.");
        }
        throw error;
    }

    try {
        const firstBrace = content.indexOf('{');
        const lastBrace = content.lastIndexOf('}');

        if (firstBrace === -1) {
            throw new Error("No JSON object start found");
        }

        let jsonString = "";
        let parsed: any = null;

        // Attempt normal parsing if we have a closing brace
        if (lastBrace !== -1 && lastBrace > firstBrace) {
            jsonString = content.substring(firstBrace, lastBrace + 1);
            try {
                parsed = JSON.parse(jsonString);
            } catch (e) {
                console.warn("[Gemini] Normal parse failed, falling back to fuzzy extraction.");
            }
        }

        // FUZZY EXTRACTION: If normal parse failed or was skipped due to truncation
        if (!parsed) {
            const nameMatch = content.match(/"name"\s*:\s*"([^"]+)"?/);
            const justificationMatch = content.match(/"justification"\s*:\s*"([^"]+)"?/);

            if (nameMatch) {
                parsed = {
                    name: nameMatch[1],
                    justification: justificationMatch ? justificationMatch[1] : ""
                };
                // console.log("[Gemini] Fuzzy extraction successful:", parsed);
            }
        }

        if (!parsed || !parsed.name) {
            console.error("[Gemini Error] Could not extract name from response:", content);
            throw new Error("Invalid AI response format: No JSON object found");
        }

        return {
            name: parsed.name.replace(/["']/g, '') || "Unknown Element",
            justification: parsed.justification || ""
        };
    } catch (e: any) {
        console.error("[Gemini Catch] Failed to process AI response:", content, e);
        throw new Error(e.message || "Invalid AI response format");
    }
}

/**
 * Suggests dynamic semantic tags for a screen based on its context.
 */
export async function suggestScreenTags(
    screenName: string,
    elements: any[],
    apiKey: string,
    model: string,
    language: string,
    imageBase64?: string,
    signal?: AbortSignal,
    customPrompt?: string
): Promise<string[]> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    const systemInstruction = getScreenTaggingPrompt(language, customPrompt);

    const prompt = `
Screen Name: ${screenName}
Visible Elements:
${elements.map(el => `- Name: "${el.name}" (Type: ${el.type})`).join('\n')}
`.trim();

    try {
        const result = await askGemini(
            prompt,
            apiKey,
            model,
            systemInstruction,
            imageBase64,
            signal,
            { taskTier: "fast", thinkingLevel: "minimal", maxOutputTokens: 1024 }
        );
        return result.split(',').map(tag => tag.trim()).filter(tag => tag.length > 0);
    } catch (e) {
        console.error("Gemini suggestScreenTags failure:", e);
        throw e;
    }
}

/**
 * Analyzes test history for flakiness and trends.
 */
export async function analyzeTestHistory(
    history: any[],
    apiKey: string,
    model: string,
    language: string,
    deepContext?: Record<string, DeepAnalysisContext> | string,
    signal?: AbortSignal,
    customPrompt?: string,
    imageBase64?: string
): Promise<string> {
    const systemInstruction = getTestHistoryAnalysisPrompt(language, customPrompt);

    const historySummary = history
        .slice()
        .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
        .slice(0, 60)
        .map(log => {
            const failedArray = log.failed_tests || [];
            return {
                suite: log.suite_name,
                status: log.status,
                device: log.device_model,
                os: log.android_version,
                time: log.timestamp,
                duration: log.duration,
                pass: log.pass_count,
                fail: log.fail_count,
                failedTests: failedArray.length > 5
                    ? [...failedArray.slice(0, 5), `...and ${failedArray.length - 5} more`]
                    : failedArray
            };
        });

    const deepContextStr = typeof deepContext === 'string'
        ? `\n\nDEEP CONTEXT (Performance & Detailed Logs):\n${deepContext}`
        : (deepContext && Object.keys(deepContext).length > 0
            ? `\n\nDEEP CONTEXT (Performance & Detailed Logs):\n${JSON.stringify(deepContext, null, 2)}`
            : "");

    const prompt = `History Data (JSON):\n${JSON.stringify(historySummary)}${deepContextStr}`;

    try {
        return await askGemini(prompt, apiKey, model, systemInstruction, imageBase64, signal, {
            taskTier: "deep",
        });
    } catch (e) {
        console.error("Gemini analyzeTestHistory failure:", e);
        throw e;
    }
}

/**
 * Summarizes the current execution suite.
 */
export async function summarizeExecution(
    tree: any[],
    apiKey: string,
    model: string,
    language: string,
    failureContext?: any[],
    signal?: AbortSignal,
    customPrompt?: string,
    imageBase64?: string
): Promise<string> {
    const cleanAnsi = (l: string) => l.replace(/\x1b\[[0-9;]*m/g, '').replace(/[\x00-\x1f\x7f-\x9f]/g, '');

    const failures: string[] = [];

    const extractFailures = (nodes: any[]) => {
        nodes.forEach(n => {
            if (n.status === 'FAIL') {
                let failInfo = `NODE: ${n.name} (${n.type})\n`;
                if (n.summary) failInfo += `SUMMARY: ${n.summary}\n`;

                const collectedLogs: string[] = [];
                if (n.failureDetail?.message) collectedLogs.push(`ERROR MESSAGE: ${n.failureDetail.message}`);
                if (n.logs && n.logs.length > 0) collectedLogs.push(...n.logs.slice(-20).map((l: string) => cleanAnsi(l)));
                if (n.children) {
                    const textChildren = n.children
                        .filter((c: any) => c.type === 'text')
                        .map((c: any) => cleanAnsi(c.content));
                    collectedLogs.push(...textChildren.slice(-20));
                }

                if (collectedLogs.length > 0) {
                    failInfo += `TECHNICAL DETAILS:\n${collectedLogs.join('\n')}\n`;
                }
                failures.push(failInfo);
            }
            if (n.children && n.children.length > 0) extractFailures(n.children);
        });
    };

    extractFailures(tree);

    const stats = { passed: 0, failed: 0 };
    const calculateStats = (nodes: any[]) => {
        if (!nodes || !Array.isArray(nodes)) return;
        nodes.forEach(n => {
            if (n.type === 'test') {
                if (n.status === 'PASS') stats.passed++;
                else stats.failed++;
            }
            if (n.children && Array.isArray(n.children) && n.children.length > 0) {
                calculateStats(n.children);
            }
        });
    };

    // Optimization: if the root is a single suite with pre-calculated stats, use them
    if (tree.length === 1 && tree[0].type === 'suite' && tree[0].stats) {
        stats.passed = tree[0].stats.passed || 0;
        stats.failed = tree[0].stats.failed || 0;
    } else {
        calculateStats(tree);
    }

    const totalTests = stats.passed + stats.failed;
    const successRate = totalTests > 0 ? ((stats.passed / totalTests) * 100).toFixed(1) : "0";

    const systemInstruction = getExecutionSummaryPrompt(language, totalTests, customPrompt);

    // Simplify tree for tokens (only structure + stats)
    const simplify = (nodes: any[]): any[] => {
        return nodes.map(n => ({
            name: n.name,
            status: n.status,
            type: n.type,
            stats: n.stats,
            children: n.children ? simplify(n.children) : undefined
        }));
    };

    const overallStats = `\n\nOVERALL STATISTICS:\n- Total Tests: ${totalTests}\n- Passed: ${stats.passed}\n- Failed: ${stats.failed}\n- Success Rate: ${successRate}%\n`;

    const failureContextStr = failureContext && failureContext.length > 0
        ? `\n\nFAILURE CONTEXT (Detailed logs for failed tests):\n${failureContext.map(f => {
            let info = `TEST: ${f.name}\n`;
            if (f.failureDetail?.message) info += `ERROR: ${f.failureDetail.message}\n`;
            if (f.logs && f.logs.length > 0) info += `LOGS:\n${f.logs.slice(-10).join('\n')}\n`;
            return info;
        }).join('\n---\n')}`
        : failures.length > 0
            ? `\n\nFAILURE CONTEXT (Detailed logs for failed tests):\n${failures.join('\n---\n')}`
            : "\n\nNo failures detected in the technical logs.";

    const prompt = `Execution Tree Structure:\n${JSON.stringify(simplify(tree))}${overallStats}${failureContextStr}`;

    try {
        return await askGemini(prompt, apiKey, model, systemInstruction, imageBase64, signal, {
            taskTier: "deep",
        });
    } catch (e) {
        console.error("Gemini summarizeExecution failure:", e);
        throw e;
    }
}

/**
 * Autonomous Exploration: Analyzes a screen and decides the next action.
 */
export async function exploreScreen(
    xmlDump: string,
    screenshotBase64: string,
    apiKey: string,
    model: string,
    language: string,
    existingMaps: ScreenMap[],
    sessionHistory: string[],
    signal?: AbortSignal,
    customPrompt?: string
): Promise<{
    screen: Partial<ScreenMap>;
    elements: UIElementMap[];
    nextAction: { type: 'click' | 'back' | 'swipe' | 'finish' | 'type_text'; targetId?: string; direction?: 'up' | 'down' | 'left' | 'right'; text?: string; details?: string };
    rationale: string;
    needs_context_files?: string[];
}> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    const systemInstruction = getExplorationPrompt(language, customPrompt);

    const actionLogs = sessionHistory.filter(log =>
        log.includes("---") ||
        log.includes("ACTION:") ||
        log.includes("AI:") ||
        log.includes("RATIONALE:") ||
        log.includes("ERROR:") ||
        log.includes("WARNING:") ||
        log.includes("FINISHED:")
    );

    const prompt = `
EXISTING MAPS (Mapped screens so far):
${formatExistingMaps(existingMaps)}

SESSION HISTORY (Action logs):
${actionLogs.slice(-30).join('\n')}

XML DUMP:
${xmlDump.substring(0, 15000)}
`.trim();

    const content = await askGemini(
        prompt,
        apiKey,
        model,
        systemInstruction,
        screenshotBase64,
        signal,
        { temperature: 0.1, responseMimeType: "application/json" }
    );

    return safeParseJson(content);
}

/**
 * AI-powered flowchart reorganization.
 */
export async function reorganizeFlowchartLayout(
    maps: ScreenMap[] | string,
    apiKey: string,
    model: string,
    language: string,
    signal?: AbortSignal,
    customPrompt?: string
): Promise<{ nodes: Record<string, { gridX: number; gridY: number }>; missed: string[] }> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    const systemInstruction = getFlowchartLayoutPrompt(language, customPrompt);
    const mappingContext = typeof maps === 'string' ? maps : formatExistingMaps(maps);



    try {
        const content = await askGemini(
            `Current Application Mapping:\n${mappingContext}`,
            apiKey,
            model,
            systemInstruction,
            undefined,
            signal,
            { temperature: 0.1, responseMimeType: "application/json", maxOutputTokens: 8192 }
        );
        return safeParseJson(content);
    } catch (error: any) {
        console.error("Gemini reorganizeFlowchartLayout Error:", error);
        throw error;
    }
}

export interface AutonomousActionResponse {
    thought: string;
    actions: {
        type: 'click' | 'type' | 'swipe' | 'back' | 'wait' | 'finish' | 'fail';
        command: string;
        locator?: string;
        details: string;
    }[];
    action?: { // Fallback for backward compatibility
        type: 'click' | 'type' | 'swipe' | 'back' | 'wait' | 'finish' | 'fail';
        command: string;
        locator?: string;
        details: string;
    };
    isStepCompleted: boolean;
    nextExpectedState: string;
}

export async function generateAutonomousAction(
    xmlDump: string,
    targetScenario: string,
    history: string[],
    apiKey: string,
    model: string,
    language: string,
    customPrompt?: string
): Promise<AutonomousActionResponse> {
    if (!apiKey) throw new Error("Missing Gemini API Key");

    const promptString = getAutonomousAgentPrompt(language, customPrompt);
    const promptText = `
${promptString}

TARGET SCENARIO:
${targetScenario}

SESSION HISTORY:
${history.slice(-30).join('\n')}

CURRENT XML DUMP:
${xmlDump.substring(0, 15000)}
    `.trim();

    const text = await askGemini(
        promptText,
        apiKey,
        model,
        undefined,
        undefined,
        undefined,
        {
            temperature: 0.2,
            topP: 0.8,
            topK: 40,
            responseMimeType: "application/json",
            responseSchema: {
                type: "OBJECT",
                properties: {
                    thought: { type: "STRING" },
                    actions: {
                        type: "ARRAY",
                        items: {
                            type: "OBJECT",
                            properties: {
                                type: { type: "STRING" },
                                command: { type: "STRING" },
                                locator: { type: "STRING" },
                                details: { type: "STRING" },
                            },
                            required: ["type", "command", "details"],
                        },
                    },
                    isStepCompleted: { type: "BOOLEAN" },
                    nextExpectedState: { type: "STRING" },
                },
                required: ["thought", "actions", "isStepCompleted", "nextExpectedState"],
            },
            taskTier: "balanced",
        }
    );

    return safeParseJson<AutonomousActionResponse>(text);
}
