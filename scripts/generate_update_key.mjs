// Generates the Ed25519 key that signs Robot Runner releases. Run it ONCE, on the maintainer's computer:
//   node scripts/generate_update_key.mjs [private-key-path]
// The private key is written encrypted (passphrase) outside the repository, by default to
// ~/.robot_runner/update-signing-key.pem. The public key is printed: paste it into UPDATE_PUBLIC_KEY
// (src-tauri/src/updater.rs). Keep a backup: without the key, installed apps refuse new updates.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { ROOT_DIR } from './ci/release_assets.mjs';

const MIN_PASSPHRASE = 20;

function fail(message) {
    console.error(`Error: ${message}`);
    process.exit(1);
}

/** Reads a line from the terminal without echoing it. */
function askSecret(prompt) {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) fail('run this in an interactive terminal: the passphrase is read without being displayed.');
    return new Promise((resolve) => {
        let value = '';
        const finish = (action) => {
            stdin.off('data', onData);
            stdin.setRawMode(false);
            stdin.pause();
            stdout.write('\n');
            action();
        };
        const onData = (chunk) => {
            for (const ch of chunk) {
                if (ch === '\r' || ch === '\n') return finish(() => resolve(value));
                if (ch === '\u0003') return finish(() => process.exit(130));
                if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
                else if (ch >= ' ') value += ch;
            }
        };
        stdout.write(prompt);
        stdin.setEncoding('utf8');
        stdin.setRawMode(true);
        stdin.resume();
        stdin.on('data', onData);
    });
}

const target = path.resolve(process.argv[2] ?? path.join(os.homedir(), '.robot_runner', 'update-signing-key.pem'));
const relative = path.relative(ROOT_DIR, target);
if (!relative.startsWith('..') && !path.isAbsolute(relative)) fail('the private key must stay outside the repository.');
if (fs.existsSync(target)) fail(`${target} already exists and will not be overwritten.`);

const passphrase = await askSecret(`Passphrase (at least ${MIN_PASSPHRASE} characters): `);
if (passphrase.length < MIN_PASSPHRASE) fail('passphrase too short.');
if (passphrase !== await askSecret('Repeat the passphrase: ')) fail('the passphrases do not match.');

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase }), { mode: 0o600, flag: 'wx' });
if (process.platform === 'win32') {
    try {
        execFileSync('icacls', [target, '/inheritance:r', '/grant:r', `${os.userInfo().username}:F`], { stdio: 'ignore' });
    } catch {
        console.warn(`Warning: could not restrict the permissions of ${target}; do it manually.`);
    }
}

console.log(`\nEncrypted private key: ${target}`);
console.log('Make a backup of it and of the passphrase.\n');
console.log('Public key (paste into UPDATE_PUBLIC_KEY, src-tauri/src/updater.rs):');
console.log(publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64'));
