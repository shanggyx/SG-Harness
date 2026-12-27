'use strict'
// WinDirStat /SaveTo CSV. Keep paths inside the worker. Only a page of direct
// children crosses IPC. Directory sizes already include all descendants.
const fs = require('node:fs')
const path = require('node:path').win32
const {isMainThread, parentPort, workerData} = require('node:worker_threads')

const MAX_BYTES = 1024 ** 3
const MAX_LINE = 65536
const PAGE = 60
const FORMAT = '请使用 WinDirStat 导出的单个本地磁盘或目录 CSV。'
const LARGE = '报告过大，请选择更小的目录扫描。'
const PARTIAL = '报告不完整或目录层级有误，请重新扫描。'
const columns = /^"([^"]+)","([^"]+)","([^"]+)","([^"]+)","([^"]+)","([^"]+)","([^"]+)","([^"]+)","([^"]+)"$/
const row = /^"([^"]+)",(\d{1,16}),(\d{1,16}),(\d{1,16}),(\d{1,16}),"[^"]*",([^,]*),(0x[0-9a-fA-F]{1,8}),0x[0-9a-fA-F]{1,16}$/
// Do not retain entire UTF-16 CSV chunks through short string slices.
const own = s => Buffer.from(s, 'utf8').toString('utf8')
const number = v => {
  const n = Number(v)
  if (!Number.isSafeInteger(n) || n < 0) throw Error(FORMAT)
  return n
}

function createIndex() {
  const nodes = [], addresses = new Map()
  // Most entries are files. Pack their UTF-8 names and two sizes in chunks.
  // Directory children refer to files by negative offsets and folders by id.
  const blobs = []
  const blockSize = 1024 * 1024
  let space = 0, files = 0, lines = 0, chars = 0
  function pack(name, size, allocated) {
    const bytes = Buffer.byteLength(name)
    const used = 20 + bytes
    if (space < used) {
      blobs.push(Buffer.allocUnsafe(blockSize))
      space = blockSize
    }
    const k = blobs.length - 1, block = blobs[k], start = blockSize - space
    block.writeUInt32LE(bytes, start)
    block.writeDoubleLE(size, start + 4)
    block.writeDoubleLE(allocated, start + 12)
    block.write(name, start + 20, bytes)
    space -= used
    return -(k * blockSize + start + 1)
  }
  function unpack(id) {
    if (id >= 0) return nodes[id].item
    const at = -1 - id, block = blobs[Math.floor(at / blockSize)], start = at % blockSize
    const name = block.toString('utf8', start + 20, start + 20 + block.readUInt32LE(start))
    return {name, size: block.readDoubleLE(start + 4), allocated: block.readDoubleLE(start + 12), id: -1}
  }
  function add(line) {
    if (!lines++) {
      const header = columns.exec(line.replace(/^\uFEFF/, ''))
      if (!header || !/windirstat/i.test(header[8])) throw Error(FORMAT)
      return
    }
    if (lines > 3200001 || chars > 140000000 || nodes.length > 450000) throw Error(LARGE)
    const match = row.exec(line)
    if (!match) throw Error(FORMAT)
    const p = match[1], kind = Number(match[7]) & 255, directory = kind === 2 || kind === 4
    if (!/^[a-zA-Z]:\\/.test(p) || /[\x00-\x1f\/\u202a-\u202e\u2066-\u2069]/.test(p) ||
        p.includes(':', 2) || /\\\\|\\\.{1,2}(?:\\|$)/.test(p) || (p.length > 3 && p.endsWith('\\')) || (!directory && kind !== 8)) throw Error(FORMAT)
    const root = nodes.length === 0, parent = root ? null : addresses.get(path.dirname(p))
    if (root && !directory || !root && (!parent || kind === 2) || directory && addresses.has(p)) throw Error(PARTIAL)
    const size = number(match[4]), allocated = number(match[5])
    const name = root ? p : p.slice(p.lastIndexOf('\\') + 1)
    chars += name.length
    if (directory) {
      const item = {name: own(name), size, allocated, id: nodes.length}
      const node = {item, path: own(p), parent, files: number(match[2]), folders: number(match[3]), children: []}
      nodes.push(node)
      addresses.set(node.path, node)
      if (parent) parent.children.push(item.id)
    } else {
      files++
      parent.children.push(pack(name, size, allocated))
    }
  }
  function finish() {
    if (!nodes.length) throw Error(FORMAT)
    if (nodes[0].files !== files || nodes[0].folders !== nodes.length - 1) throw Error(PARTIAL)
    addresses.clear()
    for (const n of nodes) {
      let expectedFiles = 0, expectedFolders = 0
      for (const child of n.children) {
        if (child < 0) expectedFiles++
        else {
          expectedFiles += nodes[child].files
          expectedFolders += nodes[child].folders + 1
        }
      }
      if (n.files !== expectedFiles || n.folders !== expectedFolders) throw Error(PARTIAL)
    }
    return {root: nodes[0].path, files, folders: nodes.length - 1}
  }
  let cache
  function view(query = {}) {
    const {id = 0, mode = 'allocated', offset = 0, filter = ''} = query
    if (![id, offset].every(Number.isSafeInteger) || !nodes[id] || offset < 0 ||
        !['allocated', 'size'].includes(mode) || typeof filter !== 'string' || filter.length > 128) throw Error('请重新选择目录。')
    const n = nodes[id], search = filter.trim().toLowerCase()
    if (!cache || cache.id !== id || cache.mode !== mode || cache.search !== search) {
      const list = []
      for (const ref of n.children) {
        const item = unpack(ref)
        if (!search || item.name.toLowerCase().includes(search)) list.push(item)
      }
      list.sort((a, b) => b[mode] - a[mode] || b.size - a.size || a.name.localeCompare(b.name, 'zh-CN'))
      cache = {id, mode, search, list}
    }
    const trail = []
    for (let item = n; item && trail.length < 8; item = item.parent) {
      trail.unshift({id: item.item.id, name: item.item.name})
    }
    if (trail[0].id !== 0) trail.unshift({id: 0, name: nodes[0].item.name})
    return {
      id, path: n.path, trail, mode, offset, files: n.files, folders: n.folders,
      size: n.item.size, allocated: n.item.allocated, count: n.children.length,
      matched: cache.list.length, limit: PAGE, items: cache.list.slice(offset, offset + PAGE)
    }
  }
  return {add, finish, view}
}

async function readIndex(file, onProgress = () => {}) {
  const st = await fs.promises.lstat(file)
  if (!st.isFile() || st.isSymbolicLink() || !st.size) throw Error(FORMAT)
  if (st.size > MAX_BYTES) throw Error(LARGE)
  const index = createIndex(), input = fs.createReadStream(file, {highWaterMark: 256 * 1024})
  const decoder = new TextDecoder('utf-8', {fatal: true})
  let carry = '', bytes = 0, pct = 0
  function consume(text) {
    let start = 0, end
    while ((end = text.indexOf('\n', start)) >= 0) {
      if (end - start > MAX_LINE) throw Error(FORMAT)
      index.add(text.slice(start, end).replace(/\r$/, ''))
      start = end + 1
    }
    carry = text.slice(start)
    if (carry.length > MAX_LINE) throw Error(FORMAT)
  }
  for await (const chunk of input) {
    bytes += chunk.length
    if (bytes > st.size) throw Error(PARTIAL)
    consume(carry + decoder.decode(chunk, {stream: true}))
    const now = Math.floor(bytes / st.size * 100)
    if (now >= pct + 2) { pct = now; onProgress(pct) }
  }
  consume(carry + decoder.decode())
  if (carry) index.add(carry.replace(/\r$/, ''))
  const end = await fs.promises.lstat(file)
  if (st.size !== bytes || end.mtimeMs !== st.mtimeMs || st.ino !== end.ino || st.size !== end.size) throw Error(PARTIAL)
  return {summary: {...index.finish(), when: st.mtimeMs}, view: index.view}
}

if (!isMainThread && workerData?.diskIndex) {
  readIndex(workerData.diskIndex, progress => parentPort.postMessage({progress})).then(index => {
    parentPort.on('message', ({seq, query}) => {
      try { parentPort.postMessage({seq, view: index.view(query)}) }
      catch { parentPort.postMessage({seq, error: '无法读取这一级目录。'}) }
    })
    parentPort.postMessage({ready: index.summary})
  }).catch(error => {
    parentPort.postMessage({error: [FORMAT, PARTIAL, LARGE].includes(error.message) ? error.message : '无法读取扫描报告，请检查文件和权限。'})
  })
}
module.exports = {createIndex, readIndex}
