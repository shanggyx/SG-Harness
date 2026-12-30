'use strict'
// Local, read-only UI. No user-selected executable, arbitrary renderer path,
// external URL, file operation or model tool is exposed.
const fs = require('node:fs')
const path = require('node:path')
const {Worker} = require('node:worker_threads')
const {spawn} = require('node:child_process')
const {createHash, randomUUID} = require('node:crypto')
const fsp = fs.promises
let engine='',reports='',create=false
try{({engine,reports,create}=require('./user-paths.cjs').diskPaths('Harness'))}catch{ /* keep manual import available */ }
// Official signed WinDirStat x64 portable v2.9.3. Other versions can import CSV.
const trusted = 'c6925752fe688aa72115723f23dbb95a7e1c55f094a7d7f30acb5f509a38045b'
const unavailable = '本机扫描工具未就绪，可以先导入 WinDirStat 的 CSV 报告。'
const offline = '扫描目录不可用，请检查数据盘和访问权限。仍可导入本地 CSV。'
const wrong = '请选择本机普通文件或目录，暂不支持网络路径和目录联接。'
const failed = '未能完成扫描，请检查路径与可用空间，或导入 WinDirStat 报告。'
const stale = '会话已结束，请重新打开磁盘分析。'
const known = new Set([unavailable, offline, wrong, failed, stale])
const safeError = e => known.has(e?.message) ? e.message : failed
async function local(file, folder) {
  if (typeof file !== 'string' || !/^[a-zA-Z]:\\/.test(file) || file.includes(':', 2) ||
      /[\x00-\x1f"<>|*?]/.test(file) || path.normalize(file) !== file) throw Error(wrong)
  const st = await fsp.lstat(file)
  if (folder ? !st.isDirectory() : !st.isFile()) throw Error(wrong)
  const resolved = await new Promise((resolve, reject) => {
    fs.realpath.native(file, (e, p) => e ? reject(e) : resolve(p))
  })
  if (st.isSymbolicLink() || resolved.toLowerCase() !== file.toLowerCase()) throw Error(wrong)
  return st
}
async function toolReady() {
  try {
    const st = await local(engine, false)
    if (st.size !== 2910384) return false
    return createHash('sha256').update(await fsp.readFile(engine)).digest('hex') === trusted
  } catch { return false }
}
async function savedReports() {
  try {
    await local(reports, true)
    const entries = (await fsp.readdir(reports, {withFileTypes:true}))
      .filter(x => x.isFile() && /^WinDirStat-[A-Za-z0-9_-]{1,80}\.csv$/i.test(x.name))
      .slice(0, 128)
    const data = await Promise.all(entries.map(async entry => {
      const st = await local(path.join(reports, entry.name), false).catch(() => null)
      return st && {name: entry.name, when: st.mtimeMs, bytes: st.size}
    }))
    return data.filter(Boolean).sort((a,b) => b.when-a.when)
  } catch { return [] }
}
async function clearScan(job) {
  if (!job.temp || !job.temp.startsWith(reports + '\\wd-') || path.dirname(job.temp) !== reports) return
  try {
    await local(job.temp, true)
    await fsp.unlink(path.join(job.temp,'scan.csv')).catch(() => {})
    await fsp.rmdir(job.temp)
    job.temp = null
  } catch { /* Never traverse unknown contents. */ }
}
async function scan(job, directory) {
  if (!await toolReady()) throw Error(unavailable)
  try {
    if(create)await fsp.mkdir(reports,{recursive:true})
    await local(reports, true)
    const space = await fsp.statfs(reports)
    if (space.bavail * space.bsize < 2 * 1024 ** 3) throw Error(offline)
    job.temp = await fsp.mkdtemp(path.join(reports, 'wd-'))
  } catch { throw Error(offline) }
  if (job.stopped) throw Error(stale)
  const file = path.join(job.temp, 'scan.csv')
  await new Promise((resolve, reject) => {
    const env = {...process.env, TEMP: job.temp, TMP: job.temp}
    for (const key of Object.keys(env)) if (/API_KEY|TOKEN|SECRET|PASSWORD|ELECTRON_RUN_AS_NODE|NODE_OPTIONS/i.test(key)) delete env[key]
    const proc = job.proc = spawn(engine, ['/SaveTo', file, directory], {
      cwd: path.dirname(engine), env, shell: false, stdio: 'ignore', windowsHide: true
    })
    const timer = setTimeout(() => { job.timedOut = true; proc.kill() }, 30 * 60 * 1000)
    proc.once('error', reject)
    proc.once('close', code => {
      clearTimeout(timer)
      job.proc = null
      if (code === 0 && !job.timedOut && !job.stopped) resolve()
      else reject(Error(failed))
    })
  })
  await local(file, false)
  return file
}

function createDiskAnalysis({dialog, window}) {
  let current, selecting = false
  function stop() {
    const job = current
    current = null
    if (!job) return
    job.stopped = true
    if (job.proc) job.proc.kill()
    if (job.worker) job.worker.terminate().catch(() => {})
    for (const {reject} of job.pending.values()) reject(Error(stale))
    job.pending.clear()
    if (job.phase !== 'scan') void clearScan(job)
  }
  function fail(job, message) {
    if (current !== job || job.stopped) return
    job.phase = 'error'
    job.error = message
    for (const {reject} of job.pending.values()) reject(Error(message))
    job.pending.clear()
    if (job.worker) { job.worker.terminate().catch(() => {}); job.worker = null }
    void clearScan(job)
  }
  async function load(job, file, folder) {
    if (folder) {
      try { file = await scan(job, file) }
      catch (e) { fail(job, safeError(e)); await clearScan(job); return }
    }
    if (current !== job) { await clearScan(job); return }
    job.phase = 'index'
    const worker = job.worker = new Worker(path.join(__dirname,'disk-index.cjs'), {
      workerData: {diskIndex: file}, resourceLimits: {maxOldGenerationSizeMb: 420}
    })
    worker.on('message', res => {
      if (current !== job || job.stopped || job.phase === 'error') return
      if (res.seq) {
        const r = job.pending.get(res.seq)
        if (r) {
          job.pending.delete(res.seq)
          if (res.error) r.reject(Error(res.error))
          else r.resolve(res.view)
        }
      } else if (res.error) fail(job, res.error)
      else if (res.ready) {
        if (folder && res.ready.root.toLowerCase() !== job.directory.toLowerCase()) return fail(job, failed)
        job.summary = res.ready
        job.phase = 'ready'
        void clearScan(job)
      } else if (res.progress) job.progress = res.progress
    })
    worker.once('error', () => fail(job, failed))
    worker.once('exit', () => { if (job.phase !== 'error') fail(job, failed) })
  }
  async function handle(arg, generation, owner) {
    const {op, key} = arg || {}
    if (op === 'list') {
      const [engineAvailable, saved] = await Promise.all([toolReady(), owner ? savedReports() : []])
      return {engineAvailable, saved}
    }
    if (op === 'begin') {
      if (selecting) throw Error('请先完成当前选择。')
      const folder = arg.kind === 'scan'
      let file
      if (arg.kind === 'saved') {
        if (!owner || typeof arg.name !== 'string' || !(await savedReports()).some(r => r.name === arg.name)) throw Error('未找到已保存的报告。')
        file = path.join(reports,arg.name)
      } else {
        if (!folder && arg.kind !== 'import') throw Error(wrong)
        selecting = true
        try {
          const res = await dialog.showOpenDialog(window(), folder
            ? {title: '选择本地磁盘或目录进行扫描', properties: ['openDirectory']}
            : {title: '打开 WinDirStat 报告', properties: ['openFile'], filters: [{name: 'WinDirStat CSV', extensions: ['csv']}]})
          if (res.canceled || !res.filePaths?.[0]) return {cancelled:true}
          file = res.filePaths[0]
        } finally { selecting = false }
      }
      if (!folder && !/\.csv$/i.test(file)) throw Error(wrong)
      try { await local(file, folder) } catch { throw Error(wrong) }
      stop()
      const job = current = {
        key: randomUUID(), generation, phase: folder ? 'scan' : 'index', progress: 0,
        directory: folder ? file : null, pending: new Map(), sequence: 0
      }
      load(job, file, folder).catch(e => fail(job, safeError(e)))
      return {key: job.key}
    }
    const job = current
    if (!job || key !== job.key || generation !== job.generation) {
      if (op === 'stop') return
      throw Error(stale)
    }
    if (op === 'stop') { stop(); return }
    if (op === 'status') return {phase: job.phase, progress: job.progress, summary: job.summary, error: job.error}
    if (op !== 'view' || job.phase !== 'ready' || job.pending.size > 4) throw Error('请稍候再试。')
    const {id, mode, offset, filter} = arg
    if (typeof filter !== 'string' || filter.length > 128 || !Number.isSafeInteger(id) ||
        !Number.isSafeInteger(offset) || !['allocated','size'].includes(mode)) throw Error('无效的目录。')
    return new Promise((resolve, reject) => {
      const seq = ++job.sequence
      job.pending.set(seq, {resolve,reject})
      job.worker.postMessage({seq, query:{id, mode, offset, filter}})
    })
  }
  return {handle, stop}
}
module.exports = {createDiskAnalysis}
