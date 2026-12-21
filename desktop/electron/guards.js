// Checks on values that reach the main process from the renderer (and, through it, from an
// MCP client) and end up as a program started or a file written. Kept apart from main.js so
// a plain Node test can run them (test/guards.test.mjs).
const fs = require('node:fs');
const path = require('node:path');

// ⚠️ Only an engine the USER chose is ever started. Every path engine:pick returns is
// remembered in a file (userData/engines.json), and every handler that spawns a binary
// refuses any other path. The renderer keeps its own copy (localStorage) and cannot add to
// this list. One exception, for installs that picked their engine before the list existed:
// while the file is missing, the first path asked for is taken as the user's and recorded.
function engineList(fileOf){
  const known = () => {
    try { const v = JSON.parse(fs.readFileSync(fileOf(), 'utf8')); return Array.isArray(v) ? v : []; }
    catch { return null; }
  };
  const rememberEngine = p => {
    const list = known() || [];
    const abs = path.resolve(p);
    if(!list.includes(abs)) list.push(abs);
    fs.writeFileSync(fileOf(), JSON.stringify(list.slice(-20), null, 2) + '\n', { mode: 0o600 });
  };
  const allowedEngine = p => {
    if(typeof p !== 'string' || !path.isAbsolute(p)) throw new Error('The engine path must be a full path.');
    const list = known();
    if(list === null){ rememberEngine(p); return p; }
    if(!list.includes(path.resolve(p)))
      throw new Error('Tabiya only starts an engine chosen in Settings › Analysis. Choose it there again.');
    return p;
  };
  return { allowedEngine, rememberEngine };
}

// A server-analysis job file. ⚠️ The path can come from an MCP client, so it is held to what a
// job file is: a full path ending in .json, never over a file that is not already a Tabiya
// job, and the runner copied beside it only over a missing file or an earlier runner.
const JOB_FORMAT = 'tabiya-job';
function writeJob(file, text, runnerSource){
  if(typeof file !== 'string' || !path.isAbsolute(file) || !/\.json$/i.test(file))
    throw new Error('A job file must be a full path ending in .json.');
  file = path.resolve(file);
  let job;
  try { job = JSON.parse(text); } catch { job = null; }
  if(job?.format !== JOB_FORMAT) throw new Error('Not a Tabiya job.');
  if(fs.existsSync(file)){
    let old = null;
    try { old = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* not JSON */ }
    if(old?.format !== JOB_FORMAT) throw new Error(`${file} already exists and is not a Tabiya job: choose another name.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  let runner = null;
  if(runnerSource && fs.existsSync(runnerSource)){
    runner = path.join(path.dirname(file), 'tabiya-runner.mjs');
    if(path.resolve(runner) !== path.resolve(runnerSource)){
      let mayReplace = !fs.existsSync(runner);
      if(!mayReplace) try { mayReplace = fs.readFileSync(runner, 'utf8').includes(JOB_FORMAT); } catch { /* unreadable */ }
      if(mayReplace) fs.copyFileSync(runnerSource, runner);
      else runner = null;
    }
  }
  return { file, runner };
}

module.exports = { engineList, writeJob, JOB_FORMAT };
