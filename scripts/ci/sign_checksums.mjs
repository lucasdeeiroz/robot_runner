// Signs the checksum list of a release, so the app only installs files published with the project key.
// Env: RELEASE_TAG, UPDATE_SIGNING_KEY (PKCS#8 PEM from scripts/generate_update_key.mjs),
//      UPDATE_SIGNING_PASSPHRASE
// Usage: node scripts/ci/sign_checksums.mjs check
//          fails early when the key is missing or is not the pair of the one built into the app
//        node scripts/ci/sign_checksums.mjs sign <assetsDir> <outputDir>
//          writes SHA256SUMS.txt (first line `robot_runner <tag>`) and SHA256SUMS.txt.sig (Ed25519, Base64)
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ROOT_DIR, TAG_REGEX } from './release_assets.mjs';

const SUMS_FILE = 'SHA256SUMS.txt';
const SIGNATURE_FILE = `${SUMS_FILE}.sig`;

function fail(message) {
    console.error(`::error::${message}`);
    process.exit(1);
}

function loadKey() {
    const source = fs.readFileSync(path.join(ROOT_DIR, 'src-tauri/src/updater.rs'), 'utf8');
    const builtIn = source.match(/pub const UPDATE_PUBLIC_KEY: &str = "([^"]*)";/)?.[1];
    if (!builtIn) {
        fail('UPDATE_PUBLIC_KEY is empty in src-tauri/src/updater.rs, so the app would refuse every update '
            + '(see docs/en/SETUP.md > Publishing a Release).');
    }
    const pem = (process.env.UPDATE_SIGNING_KEY || '').trim();
    const passphrase = process.env.UPDATE_SIGNING_PASSPHRASE || '';
    if (!pem || !passphrase) {
        fail('UPDATE_SIGNING_KEY and UPDATE_SIGNING_PASSPHRASE secrets are not set (see docs/en/SETUP.md > Publishing a Release).');
    }
    let key;
    try {
        key = crypto.createPrivateKey({ key: pem, format: 'pem', passphrase });
    } catch {
        fail('UPDATE_SIGNING_KEY could not be opened with UPDATE_SIGNING_PASSPHRASE.');
    }
    if (key.asymmetricKeyType !== 'ed25519') fail('UPDATE_SIGNING_KEY is not an Ed25519 key.');
    const publicKey = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' }).subarray(-32).toString('base64');
    if (publicKey !== builtIn) fail('UPDATE_SIGNING_KEY is not the pair of UPDATE_PUBLIC_KEY in src-tauri/src/updater.rs.');
    return key;
}

const [mode, assetsDir, outputDir] = process.argv.slice(2);
const key = loadKey();

if (mode === 'check') {
    console.log('Update signing key OK');
} else if (mode === 'sign' && assetsDir && outputDir) {
    const tag = (process.env.RELEASE_TAG || '').trim();
    if (!TAG_REGEX.test(tag)) fail(`Invalid release tag "${tag}".`);
    const names = fs.readdirSync(assetsDir).filter(name => name !== SUMS_FILE && name !== SIGNATURE_FILE).sort();
    if (names.length === 0) fail(`No assets to sign in ${assetsDir}.`);
    const lines = names.map(name => {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(assetsDir, name))).digest('hex');
        return `${hash}  ${name}`;
    });
    const sums = Buffer.from(`robot_runner ${tag}\n${lines.join('\n')}\n`, 'utf8');
    fs.writeFileSync(path.join(outputDir, SUMS_FILE), sums);
    fs.writeFileSync(path.join(outputDir, SIGNATURE_FILE), `${crypto.sign(null, sums, key).toString('base64')}\n`);
    console.log(sums.toString('utf8'));
} else {
    fail('Usage: sign_checksums.mjs check | sign <assetsDir> <outputDir>');
}
