const { execSync, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const projectDir = __dirname;
const cliPath = path.join(projectDir, 'node_modules', 'electron-builder', 'out', 'cli', 'cli.js');
const logFile = path.join(projectDir, 'build_log.txt');

// The core problem: electron-builder runs `npm ls --json` internally
// and the output gets polluted. electron-builder uses whatever `npm` 
// is on PATH. The PowerShell profile adds noise.
// 
// Fix approach: Monkey-patch the node module collector to use a clean npm call.
// OR: just ensure npm.cmd is callable from cmd.exe cleanly.

const cleanEnv = Object.assign({}, process.env);
cleanEnv.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
// Use PROGRA~1 short path to avoid space issues  
cleanEnv.PATH = 'C:\\PROGRA~1\\nodejs;C:\\nvm4w\\nodejs;C:\\Windows\\System32;C:\\Windows';
cleanEnv.npm_config_loglevel = 'error';
cleanEnv.NO_UPDATE_NOTIFIER = '1';

// Quick test: does npm work with this PATH?
const t = spawnSync('npm.cmd', ['--version'], {
  env: cleanEnv, shell: 'C:\\Windows\\System32\\cmd.exe',
  cwd: projectDir, timeout: 15000
});
const npmVer = (t.stdout||Buffer.alloc(0)).toString().trim();
const npmErr = (t.stderr||Buffer.alloc(0)).toString().trim();
fs.writeFileSync(path.join(projectDir, 'npm_ls_test.txt'),
  'npm --version: ' + npmVer + '\nerr: ' + npmErr + '\nexit: ' + t.status);

if (!npmVer || t.status !== 0) {
  fs.writeFileSync(logFile, 'FAILED: npm not working.\nnpm ver: '+npmVer+'\nerr: '+npmErr);
  process.exit(1);
}

// Run electron-builder
try {
  const result = execSync(
    '"' + process.execPath + '" "' + cliPath + '" --win --x64',
    {
      cwd: projectDir,
      stdio: 'pipe',
      timeout: 600000,
      maxBuffer: 50 * 1024 * 1024,
      env: cleanEnv,
      shell: 'C:\\Windows\\System32\\cmd.exe'
    }
  );
  fs.writeFileSync(logFile, 'SUCCESS\n' + result.toString());
} catch (e) {
  const out = (e.stdout ? e.stdout.toString() : '') +
    '\nSTDERR:\n' + (e.stderr ? e.stderr.toString() : '');
  fs.writeFileSync(logFile, 'FAILED exit=' + e.status + '\n' + out);
}
