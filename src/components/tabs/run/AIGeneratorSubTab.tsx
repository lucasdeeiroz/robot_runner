
import { useState, useRef, useCallback, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import {
    Wand2, Eraser, FileDown, FileText, Copy, Trash2, AlertCircle, CheckCircle2, Settings, Briefcase, Server
} from 'lucide-react';
import { Button } from '@/components/atoms/Button';
import { Textarea } from '@/components/atoms/Textarea';
import { Select } from '@/components/atoms/Select';
import { Switch } from '@headlessui/react';
import { useSettings } from '@/lib/settings';
import { feedback } from '@/lib/feedback';
import { AiButton } from "@/components/atoms/AiButton";
import { generateRefinedTestCases as generateWithGemini, AIGenerationType } from '@/lib/dashboard/gemini';
import { generateRefinedTestCases as generateWithClaude } from '@/lib/dashboard/claude';
import { generateRefinedTestCases as generateWithOpenAI } from '@/lib/dashboard/openai';
import { generateRefinedTestCases as generateWithClaudeCode } from '@/lib/dashboard/claudeCode';
import { getAiContext } from '@/lib/dashboard/historyAnalysisUtils';
import { exportToXlsx, exportToDocx } from '@/lib/dashboard/export';
import { addToHistory } from '../dashboard/HistoryPanel';
import { save } from '@/lib/platform/dialog';
import { invoke, isTauriRuntime } from '@/lib/transport';
import clsx from 'clsx';
import { createJiraIssue } from '@/lib/integrations/jira';
import { createAzureWorkItem } from '@/lib/integrations/azureDevOps';
import { createTestLinkSuiteAndCases } from '@/lib/integrations/testLink';

interface AIGeneratorSubTabProps {
    onNavigate?: (page: string) => void;
}

interface AIGeneratorCacheEntry {
    requirements: string;
    generatedContent: string;
    genType: AIGenerationType;
    useMapping: boolean;
}
const aiGeneratorCacheMap = new Map<string, AIGeneratorCacheEntry>();

export function AIGeneratorSubTab({ onNavigate }: AIGeneratorSubTabProps) {
    const { t, i18n } = useTranslation();
    const { settings, activeProfileId } = useSettings();
    const cacheKey = activeProfileId || 'default';
    const cachedAi = aiGeneratorCacheMap.get(cacheKey);

    const [requirements, setRequirements] = useState(() => cachedAi?.requirements ?? '');
    const [generatedContent, setGeneratedContent] = useState(() => cachedAi?.generatedContent ?? '');
    const [genType, setGenType] = useState<AIGenerationType>(() => cachedAi?.genType ?? 'test_case');
    const [useMapping, setUseMapping] = useState(() => cachedAi?.useMapping ?? true);
    const [isGenerating, setIsGenerating] = useState(false);

    // Sync cache
    useEffect(() => {
        aiGeneratorCacheMap.set(cacheKey, {
            requirements,
            generatedContent,
            genType,
            useMapping
        });
    }, [cacheKey, requirements, generatedContent, genType, useMapping]);

    const [isExportingJira, setIsExportingJira] = useState(false);
    const [isExportingAzure, setIsExportingAzure] = useState(false);
    const [isExportingTestLink, setIsExportingTestLink] = useState(false);

    const parseGeneratedContent = (content: string, defaultType: string): { title: string; description: string } => {
        const lines = content.split('\n');
        let title = "";

        for (let line of lines) {
            const trimmed = line.trim();
            if (trimmed.startsWith('#')) {
                title = trimmed.replace(/^#+\s*/, '');
                break;
            } else if (trimmed.startsWith('Title:') || trimmed.startsWith('Summary:')) {
                title = trimmed.replace(/^(Title|Summary):\s*/i, '');
                break;
            }
        }

        if (!title) {
            for (let line of lines) {
                const trimmed = line.trim();
                if (trimmed) {
                    title = trimmed;
                    break;
                }
            }
        }

        if (title.length > 80) {
            title = title.substring(0, 80) + "...";
        }
        if (!title) {
            title = `AI Generated ${defaultType} - ${new Date().toLocaleDateString()}`;
        }

        return {
            title,
            description: content
        };
    };

    const parseTestCasesForTestLink = (content: string): Array<{ name: string; summary: string, steps: Array<{ action: string; expectedResult: string }> }> => {
        const lines = content.split('\n');
        const testCases: Array<{ name: string; summary: string, steps: Array<{ action: string; expectedResult: string }> }> = [];

        let currentCaseName = "";
        let currentSummaryLines: string[] = [];
        let currentSteps: Array<{ action: string; expectedResult: string }> = [];
        let inStepsSection = false;

        const pushCurrentTestCase = () => {
            if (currentCaseName) {
                let refinedSteps: Array<{ action: string; expectedResult: string }> = [];

                const isBdd = [...currentSummaryLines, ...currentSteps.map(s => s.action)].some(l => /^(?:\d+[\.)]?\s*)?(?:Given|When|Then|Dado|Quando|Ent[ãa]o)/i.test(l));
                if (isBdd) {
                    const allGherkinLines = [...currentSummaryLines, ...currentSteps.map(s => s.action)].filter(l => /^(?:\d+[\.)]?\s*)?(?:Given|When|Then|And|But|Dado|Quando|Ent[ãa]o|E\s|Mas)\b/i.test(l));
                    for (const line of allGherkinLines) {
                        if (/^(?:\d+[\.)]?\s*)?(?:Then|Ent[ãa]o)/i.test(line)) {
                            if (refinedSteps.length > 0) {
                                refinedSteps[refinedSteps.length - 1].expectedResult += (refinedSteps[refinedSteps.length - 1].expectedResult ? "<br/>" : "") + line;
                            } else {
                                refinedSteps.push({ action: "Verificar resultado", expectedResult: line });
                            }
                        } else if (/^(?:\d+[\.)]?\s*)?(?:Given|When|And|But|Dado|Quando|E\s|Mas)\b/i.test(line)) {
                            refinedSteps.push({ action: line, expectedResult: "" });
                        }
                    }
                } else {
                    for (const step of currentSteps) {
                        if (/^\s*(?:-|\*|\d+[\.)]?)\s*(?:Verificar|Validar|Garantir|Certificar|Then|Ent[ãa]o)/i.test(step.action)) {
                            if (refinedSteps.length > 0) {
                                refinedSteps[refinedSteps.length - 1].expectedResult += (refinedSteps[refinedSteps.length - 1].expectedResult ? "<br/>" : "") + step.action;
                            } else {
                                refinedSteps.push({ action: "Verificar resultado", expectedResult: step.action });
                            }
                        } else {
                            refinedSteps.push({ action: step.action, expectedResult: "" });
                        }
                    }
                }

                const thenLine = currentSummaryLines.find(l => /^Then|Ent[ãa]o/i.test(l));
                if (thenLine && refinedSteps.length > 0 && !refinedSteps[refinedSteps.length - 1].expectedResult) {
                    refinedSteps[refinedSteps.length - 1].expectedResult = thenLine.replace(/^(?:Then|Ent[ãa]o)\s*/i, '');
                }

                if (refinedSteps.length === 0) {
                    refinedSteps.push({ action: "Executar fluxo do cenário", expectedResult: thenLine ? thenLine.replace(/^(?:Then|Ent[ãa]o)\s*/i, '') : "Sucesso" });
                }

                testCases.push({
                    name: currentCaseName,
                    summary: currentSummaryLines.join('<br/>'),
                    steps: refinedSteps
                });
            }
        };

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmed = line.trim();
            const isScenario = /^(?:Scenario(?:\s+Outline)?|Cen[áa]rio|Escenario|Test Case|Caso de Teste)[\s\d]*:/i.test(trimmed);

            if (isScenario) {
                pushCurrentTestCase();
                currentCaseName = trimmed.replace(/^(?:Scenario(?:\s+Outline)?|Cen[áa]rio|Escenario|Test Case|Caso de Teste)[\s\d]*:\s*/i, '').trim() || trimmed;
                currentSummaryLines = [];
                currentSteps = [];
                inStepsSection = false;
            } else if (/^(?:Steps:|Passos:|Pasos:)/i.test(trimmed)) {
                inStepsSection = true;
            } else if (/^(?:\d+[\.)]?\s*)?(?:Given|When|Then|And|But|Dado|Quando|Ent[ãa]o|E\s|Mas)\b/i.test(trimmed)) {
                currentSteps.push({ action: trimmed, expectedResult: "" });
            } else if (/^(?:-|\d+\.)/.test(trimmed)) {
                currentSteps.push({ action: trimmed, expectedResult: "" });
            } else if (trimmed.length > 0) {
                if (!inStepsSection) {
                    currentSummaryLines.push(trimmed);
                }
            }
        }

        pushCurrentTestCase();

        if (testCases.length === 0) {
            const nonComments = lines.map(l => l.trim()).filter(l => l.length > 0 && !l.startsWith('#'));
            testCases.push({
                name: "AI Generated Test Suite",
                summary: "Generated from AI requirements.",
                steps: nonComments.length > 0 ? nonComments.map(c => ({ action: c, expectedResult: "" })) : [{ action: "Execute automated suite.", expectedResult: "Success" }]
            });
        }

        return testCases;
    };

    const handleExportJira = async () => {
        if (!generatedContent.trim()) return;
        if (!settings.jira?.enabled || !settings.jira?.host || !settings.jira?.email || !settings.jira?.apiToken || !settings.jira?.projectKey) {
            feedback.toast.error(t('settings.integrations.jira.export_failed') + ": Integration is not configured or disabled.");
            onNavigate?.('settings');
            return;
        }

        setIsExportingJira(true);
        try {
            const type = genType === 'bug' ? 'Bug' : 'Story';
            const { title, description } = parseGeneratedContent(generatedContent, type);
            const res = await createJiraIssue(title, description, type, settings.jira);
            feedback.toast.success(t('settings.integrations.jira.export_success', { key: res.key }));
        } catch (e: any) {
            feedback.toast.error(t('settings.integrations.jira.export_failed') + ": " + (e.message || String(e)));
        } finally {
            setIsExportingJira(false);
        }
    };

    const handleExportAzure = async () => {
        if (!generatedContent.trim()) return;
        if (!settings.azureDevOps?.enabled || !settings.azureDevOps?.org || !settings.azureDevOps?.project || !settings.azureDevOps?.pat) {
            feedback.toast.error(t('settings.integrations.azure.export_failed') + ": Integration is not configured or disabled.");
            onNavigate?.('settings');
            return;
        }

        setIsExportingAzure(true);
        try {
            const type = genType === 'bug' ? 'Bug' : 'PBI';
            const { title, description } = parseGeneratedContent(generatedContent, type);
            const htmlDescription = description.replace(/\n/g, '<br/>');
            const res = await createAzureWorkItem(title, htmlDescription, type, settings.azureDevOps);
            feedback.toast.success(t('settings.integrations.azure.export_success', { id: res.id }));
        } catch (e: any) {
            feedback.toast.error(t('settings.integrations.azure.export_failed') + ": " + (e.message || String(e)));
        } finally {
            setIsExportingAzure(false);
        }
    };

    const handleExportTestLink = async () => {
        if (!generatedContent.trim()) return;
        if (!settings.testLink?.enabled || !settings.testLink?.url || !settings.testLink?.devKey || !settings.testLink?.projectId) {
            feedback.toast.error(t('settings.integrations.testlink.export_failed') + ": Integration is not configured or disabled.");
            onNavigate?.('settings');
            return;
        }

        setIsExportingTestLink(true);
        try {
            const testCases = parseTestCasesForTestLink(generatedContent);
            const suiteName = `AI Suite - ${new Date().toLocaleDateString()}`;
            await createTestLinkSuiteAndCases(suiteName, testCases, settings.testLink);
            feedback.toast.success(t('settings.integrations.testlink.export_success'));
        } catch (e: any) {
            feedback.toast.error(t('settings.integrations.testlink.export_failed') + ": " + (e.message || String(e)));
        } finally {
            setIsExportingTestLink(false);
        }
    };

    const provider = settings.aiProvider || 'gemini';
    const apiKey = provider === 'gemini' ? settings.geminiApiKey : provider === 'claude' ? settings.claudeApiKey : provider === 'openai' ? settings.openaiApiKey : 'CLI_MODE';
    const model = provider === 'gemini' ? settings.geminiModel : provider === 'claude' ? settings.claudeModel : provider === 'openai' ? settings.openaiModel : provider === 'claude-code' ? 'claude-code' : 'antigravity-cli';
    const hasApiKey = (provider === 'claude-code' || provider === 'antigravity-cli') ? true : !!apiKey;

    const handleGenerate = async (customPrompt?: string) => {
        if (!requirements.trim() || !hasApiKey) return;

        setIsGenerating(true);
        try {
            let mapsContext: string | undefined = undefined;
            if (useMapping) {
                const contextResponse = await getAiContext('artifact_generation', {
                    profile_id: activeProfileId || undefined,
                    custom_mappings_dir: settings.paths?.mappings
                });
                mapsContext = contextResponse.context;
            }

            let aiResponse = "";
            const currentLang = i18n.language === 'pt' ? 'Portuguese' : i18n.language === 'es' ? 'Spanish' : 'English';

            let attempts = 0;
            const maxAttempts = 3;

            while (attempts < maxAttempts) {
                try {
                    if (provider === 'gemini') {
                        aiResponse = await generateWithGemini(requirements, apiKey as string, model, currentLang, mapsContext as any, genType, undefined, customPrompt);
                    } else if (provider === 'claude') {
                        aiResponse = await generateWithClaude(requirements, apiKey as string, model, currentLang, mapsContext as any, genType, undefined, customPrompt);
                    } else if (provider === 'openai') {
                        aiResponse = await generateWithOpenAI(requirements, apiKey as string, model, currentLang, mapsContext as any, genType, undefined, customPrompt);
                    } else if (provider === 'claude-code') {
                        aiResponse = await generateWithClaudeCode(requirements, settings.paths.automationRoot || '', currentLang, mapsContext as any, genType, customPrompt, settings.claudeCodeToken);
                    } else if (provider === 'antigravity-cli') {
                        const { generateRefinedTestCases } = await import('@/lib/dashboard/antigravityCode');
                        aiResponse = await generateRefinedTestCases(requirements, settings.paths.automationRoot || '', currentLang, mapsContext as any, genType, customPrompt, settings.antigravityApiKey);
                    }
                    break; // Success
                } catch (error: any) {
                    attempts++;
                    console.warn(`AI Generator Error (Attempt ${attempts} of ${maxAttempts}):`, error);

                    if (attempts < maxAttempts) {
                        feedback.toast.info(t('ai_agent.retry_attempt', { defaultValue: `Connection failed. Retrying... (${attempts}/${maxAttempts})` }));
                        await new Promise(resolve => setTimeout(resolve, 2000 * attempts));
                    } else {
                        throw error;
                    }
                }
            }

            setGeneratedContent(aiResponse);
            feedback.toast.success(t('dashboard.generator.success', { method: `${provider.charAt(0).toUpperCase() + provider.slice(1)} AI` }));
        } catch (e: any) {
            console.error("AI generation failed:", e);
            const errorMessage = e?.message || (typeof e === 'string' ? e : JSON.stringify(e)) || "Unknown Error";
            feedback.toast.error(t("dashboard.actions.ai_failed", { error: errorMessage }));
        } finally {
            setIsGenerating(false);
        }
    };

    const handleClearInput = () => setRequirements('');
    const handleClearOutput = () => setGeneratedContent('');

    const handleCopy = () => {
        if (!generatedContent) return;
        navigator.clipboard.writeText(generatedContent);
        feedback.toast.success(t('common.copied', "Copied!"));
    };

    const handleExportXlsx = async () => {
        if (!generatedContent.trim()) return;
        try {
            const blob = await exportToXlsx(generatedContent, i18n.language);
            if (blob) {
                addToHistory("XLSX", `ai_artifact_${new Date().getTime()}.xlsx`, blob);
            }
            feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
        } catch (e) {
            feedback.toast.error("dashboard.export.error", e);
        }
    };

    const handleExportDocx = async () => {
        if (!generatedContent.trim()) return;
        try {
            const blob = await exportToDocx(generatedContent, i18n.language);
            if (blob) {
                addToHistory("DOCX", `ai_artifact_${new Date().getTime()}.docx`, blob);
            }
            feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
        } catch (e) {
            feedback.toast.error("dashboard.export.error", e);
        }
    };

    const handleExportRobot = async () => {
        if (!generatedContent.trim()) return;

        try {
            if (!isTauriRuntime()) {
                const blob = new Blob([generatedContent], { type: 'text/plain;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `script_${Date.now()}.robot`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 5000);
                feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
                return;
            }
            const filePath = await save({
                filters: [{
                    name: 'Robot Framework Script',
                    extensions: ['robot']
                }],
                defaultPath: `script_${new Date().getTime()}.robot`
            });

            if (filePath) {
                await invoke('fs_write_text_file', { path: filePath, content: generatedContent });
                feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
            }
        } catch (e) {
            console.error("Native export failed:", e);
            feedback.toast.error("dashboard.export.error", e);
        }
    };

    const handleExportTestLinkXml = async () => {
        if (!generatedContent.trim()) return;

        try {
            const testCases = parseTestCasesForTestLink(generatedContent);
            const suiteName = `AI Suite - ${new Date().toLocaleDateString()}`;

            let xml = `<?xml version="1.0" encoding="UTF-8"?>\n<testsuite name="${suiteName.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}">\n`;

            testCases.forEach(tc => {
                xml += `  <testcase name="${tc.name.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}">\n`;
                xml += `    <summary><![CDATA[<p>${tc.summary}</p>]]></summary>\n`;
                xml += `    <steps>\n`;

                tc.steps.forEach((step) => {
                    const actionHtml = step.action ? step.action.replace(/]]>/g, ']]]]><![CDATA[>') : '';
                    const expectedHtml = step.expectedResult ? step.expectedResult.replace(/]]>/g, ']]]]><![CDATA[>') : '';

                    xml += `      <step>\n`;
                    xml += `        <actions><![CDATA[<p>${actionHtml}</p>]]></actions>\n`;
                    xml += `        <expectedresults><![CDATA[<p>${expectedHtml}</p>]]></expectedresults>\n`;
                    xml += `      </step>\n`;
                });

                xml += `    </steps>\n`;
                xml += `  </testcase>\n`;
            });

            xml += `</testsuite>`;

            if (!isTauriRuntime()) {
                const blob = new Blob([xml], { type: 'application/xml;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `testlink_${Date.now()}.xml`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                setTimeout(() => URL.revokeObjectURL(url), 5000);
                feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
                return;
            }
            const filePath = await save({
                filters: [{
                    name: 'TestLink XML',
                    extensions: ['xml']
                }],
                defaultPath: `testlink_${new Date().getTime()}.xml`
            });

            if (filePath) {
                await invoke('fs_write_text_file', { path: filePath, content: xml });
                feedback.toast.success(t('dashboard.export.success', "Successfully exported!"));
            }
        } catch (e) {
            console.error("Native export failed:", e);
            feedback.toast.error("dashboard.export.error", e);
        }
    };

    const typeOptions = [
        { value: 'test_case', label: t('dashboard.generator.types.test_case', "Test Cases (BDD)") },
        { value: 'test_case_traditional', label: t('dashboard.generator.types.test_case_traditional', "Test Cases (Tradicional / Passo a Passo)") },
        { value: 'robot_script', label: t('dashboard.generator.types.robot_script', "Robot Framework Script") },
        { value: 'pbi', label: t('dashboard.generator.types.pbi', "Product Backlog Item (PBI)") },
        { value: 'improvement', label: t('dashboard.generator.types.improvement', "Functional Improvement") },
        { value: 'bug', label: t('dashboard.generator.types.bug', "Bug Report") },
    ];

    const [leftPaneWidth, setLeftPaneWidth] = useState<number>(50);
    const [isDragging, setIsDragging] = useState<boolean>(false);

    const containerRef = useRef<HTMLDivElement>(null);

    const handlePointerDown = useCallback((e: React.PointerEvent) => {
        setIsDragging(true);
        e.preventDefault();
    }, []);

    useEffect(() => {
        if (!isDragging) return;

        const handlePointerMove = (e: PointerEvent) => {
            if (!containerRef.current) return;
            const containerRect = containerRef.current.getBoundingClientRect();
            let newWidth = ((e.clientX - containerRect.left) / containerRect.width) * 100;
            newWidth = Math.max(25, Math.min(newWidth, 75));
            setLeftPaneWidth(newWidth);
        };

        const handlePointerUp = () => {
            setIsDragging(false);
        };

        window.addEventListener('pointermove', handlePointerMove);
        window.addEventListener('pointerup', handlePointerUp);

        return () => {
            window.removeEventListener('pointermove', handlePointerMove);
            window.removeEventListener('pointerup', handlePointerUp);
        };
    }, [isDragging]);

    return (
        <div
            ref={containerRef}
            className={clsx("flex-1 min-h-0 flex flex-col lg:flex-row gap-4 overflow-y-auto lg:overflow-hidden", isDragging && "select-none cursor-col-resize")}
            style={{ '--left-width': `${leftPaneWidth}%` } as React.CSSProperties}
        >
            {/* Input Panel */}
            <div className="bg-surface-variant/10 rounded-2xl p-3 sm:p-4 border border-outline-variant/30 flex flex-col min-h-[280px] lg:min-h-0 shrink-0 w-full lg:w-[var(--left-width)]">
                <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-semibold text-on-surface-variant uppercase tracking-wider flex items-center gap-2">
                        <Wand2 size={16} />
                        {t('dashboard.generator.title', "AI Artifact Generator")}
                    </h3>
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={handleClearInput}
                        className="text-on-surface-variant hover:text-error h-8 w-8 p-0"
                        title={t('common.clear')}
                    >
                        <Eraser size={16} />
                    </Button>
                </div>

                <div className="flex flex-col gap-4 flex-1 min-h-0">
                    <div className="flex flex-col gap-2">
                        <label className="text-xs font-medium text-on-surface-variant/70 px-1">
                            {t('dashboard.generator.type_label', "Generation Type")}
                        </label>
                        <Select
                            value={genType}
                            onChange={(e) => setGenType(e.target.value as AIGenerationType)}
                            options={typeOptions}
                            className="w-full"
                        />
                    </div>

                    <Textarea
                        value={requirements}
                        onChange={(e) => setRequirements(e.target.value)}
                        placeholder={t('dashboard.generator.input_placeholder', "Paste your requirements here...")}
                        containerClassName="flex-1 flex flex-col min-h-0"
                        className="flex-1 font-mono custom-scrollbar resize-none text-sm p-4 bg-surface"
                    />

                    <div className="flex flex-col gap-3">
                        <div className="flex items-center justify-between bg-surface-variant/20 p-3 rounded-xl border border-outline-variant/20">
                            <div className="flex flex-col">
                                <span className="text-sm font-medium text-on-surface">{t('dashboard.generator.use_mapping', "Use App Mapping")}</span>
                                <span className="text-[10px] text-on-surface-variant/70">{t('dashboard.generator.use_mapping_hint', "Increase precision using screen elements")}</span>
                            </div>
                            <Switch
                                checked={useMapping}
                                onChange={setUseMapping}
                                className={clsx(
                                    useMapping ? 'bg-primary' : 'bg-surface-variant',
                                    'relative inline-flex h-6 w-11 flex-shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out'
                                )}
                            >
                                <span className="sr-only">{t('dashboard.generator.use_mapping', "Use App Mapping")}</span>
                                <span
                                    aria-hidden="true"
                                    className={clsx(
                                        useMapping ? 'translate-x-5' : 'translate-x-0',
                                        'pointer-events-none inline-block h-5 w-5 transform rounded-full bg-surface shadow ring-0 transition duration-200 ease-in-out'
                                    )}
                                />
                            </Switch>
                        </div>

                        {!hasApiKey ? (
                            <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-error/10 border border-error/20 rounded-xl text-error text-xs">
                                <div className='flex items-center gap-2'>
                                    <AlertCircle size={14} />
                                    <span>{t('dashboard.generator.key_required', { provider: provider.charAt(0).toUpperCase() + provider.slice(1) })}</span>
                                </div>
                                <Button
                                    onClick={() => onNavigate?.('settings')}
                                    variant="ghost"
                                    size="sm"
                                    className="text-on-surface-variant/60 hover:text-primary"
                                    leftIcon={<Settings size={14} />}
                                >
                                    {t('common.go_to_settings', "Go to Settings")}
                                </Button>
                            </div>
                        ) : (
                            <AiButton
                                id="test_generator"
                                onClick={(_e, customPrompt) => handleGenerate(customPrompt)}
                                isLoading={isGenerating}
                                disabled={!requirements.trim() || isGenerating}
                                label={t('dashboard.generator.generate_button', "Generate with AI")}
                                showTextAlways
                                allowCustomPrompt={false}
                                className="w-full justify-center h-11 text-base shadow-none border-none bg-transparent hover:bg-transparent"
                            />
                        )}
                    </div>
                </div>
            </div>

            {/* Splitter Divider */}
            <div
                className="hidden lg:flex w-1 bg-outline-variant/30 hover:bg-primary/60 cursor-col-resize shrink-0 transition-colors z-10 shadow-[0_0_0_2px_transparent] hover:shadow-[0_0_0_2px_rgba(var(--color-primary),0.2)] self-stretch rounded-full"
                onPointerDown={handlePointerDown}
            />

            {/* Editor/Output Panel */}
            <div className="bg-surface-variant/10 rounded-2xl p-3 sm:p-4 border border-outline-variant/30 flex-1 flex flex-col min-h-[280px] lg:min-h-0">
                <div className="flex items-center justify-between mb-3">
                    <h3 className="text-sm font-semibold text-on-surface-variant uppercase tracking-wider flex items-center gap-2">
                        <CheckCircle2 size={16} className={generatedContent ? "text-primary" : "text-on-surface-variant/30"} />
                        {t('dashboard.editor.title', "Generated Content")}
                    </h3>
                    <div className="flex gap-2">
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={handleCopy}
                            disabled={!generatedContent}
                            className="text-on-surface-variant h-8 w-8 p-0"
                            title={t('common.copy')}
                        >
                            <Copy size={16} />
                        </Button>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={handleClearOutput}
                            disabled={!generatedContent}
                            className="text-on-surface-variant hover:text-error h-8 w-8 p-0"
                            title={t('common.clear')}
                        >
                            <Trash2 size={16} />
                        </Button>
                    </div>
                </div>

                <Textarea
                    value={generatedContent}
                    onChange={(e) => setGeneratedContent(e.target.value)}
                    placeholder={t('dashboard.generator.empty_state', "Generated content will appear here...")}
                    containerClassName="flex-1 flex flex-col min-h-0"
                    className="flex-1 font-mono custom-scrollbar resize-none whitespace-pre-wrap text-sm p-4 bg-surface"
                />

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 mt-4">
                    <Button
                        variant="outline"
                        onClick={handleExportXlsx}
                        disabled={!generatedContent || genType === 'robot_script'}
                        leftIcon={<FileDown size={16} className="text-green-600" />}
                        className="justify-center h-10"
                    >
                        {t('dashboard.actions.export_xlsx', "Excel (.xlsx)")}
                    </Button>
                    <Button
                        variant="outline"
                        onClick={handleExportDocx}
                        disabled={!generatedContent || genType === 'robot_script'}
                        leftIcon={<FileText size={16} className="text-blue-600" />}
                        className="justify-center h-10"
                    >
                        {t('dashboard.actions.export_docx', "Word (.docx)")}
                    </Button>
                    {genType === 'robot_script' && (
                        <Button
                            variant="primary"
                            onClick={handleExportRobot}
                            disabled={!generatedContent}
                            leftIcon={<FileText size={16} />}
                            className="justify-center h-10 lg:col-span-2 md:col-span-2"
                        >
                            {t('dashboard.actions.export_robot', "Robot Script (.robot)")}
                        </Button>
                    )}
                    {settings.jira?.enabled && (
                        <Button
                            variant="outline"
                            onClick={handleExportJira}
                            disabled={!generatedContent || isExportingJira}
                            leftIcon={<Briefcase size={16} className="text-primary" />}
                            className="justify-center h-10"
                        >
                            {isExportingJira ? t('settings.integrations.testing') : "Jira Software"}
                        </Button>
                    )}
                    {settings.azureDevOps?.enabled && (
                        <Button
                            variant="outline"
                            onClick={handleExportAzure}
                            disabled={!generatedContent || isExportingAzure}
                            leftIcon={<Briefcase size={16} className="text-blue-500" />}
                            className="justify-center h-10"
                        >
                            {isExportingAzure ? t('settings.integrations.testing') : "Azure DevOps"}
                        </Button>
                    )}
                    {settings.testLink?.enabled && (
                        <Button
                            variant="outline"
                            onClick={handleExportTestLink}
                            disabled={!generatedContent || isExportingTestLink || genType === 'robot_script'}
                            leftIcon={<Server size={16} className="text-orange-500" />}
                            className="justify-center h-10"
                        >
                            {isExportingTestLink ? t('settings.integrations.testing') : "TestLink"}
                        </Button>
                    )}
                    {useMapping && (genType === 'test_case' || genType === 'test_case_traditional') && (
                        <Button
                            variant="outline"
                            onClick={handleExportTestLinkXml}
                            disabled={!generatedContent}
                            leftIcon={<FileDown size={16} className="text-orange-500" />}
                            className="justify-center h-10"
                        >
                            {t('dashboard.actions.export_testlink_xml', "TestLink (.xml)")}
                        </Button>
                    )}
                </div>
            </div>
        </div>
    );
}
