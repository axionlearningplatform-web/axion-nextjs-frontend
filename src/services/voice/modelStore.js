// Big on-device model files (Moonshine v2, Parakeet): downloaded once, then kept in the
// browser. The Cache API is used where it exists (https); plain http (e.g. an iPad testing
// against a Mac on the LAN) has no Cache API, so those browsers keep them in IndexedDB instead
// of downloading hundreds of MB on every visit. Runs in workers and pages alike.

const DB_NAME = "axion-models"
const STORE = "files"

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("no IndexedDB"))
      return
    }
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function dbGet(key) {
  const db = await openDb()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(STORE, "readonly").objectStore(STORE).get(key)
      request.onsuccess = () => resolve(request.result || null)
      request.onerror = () => reject(request.error)
    })
  } finally {
    db.close()
  }
}

async function dbPut(key, value) {
  const db = await openDb()
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite")
      tx.objectStore(STORE).put(value, key)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
  } finally {
    db.close()
  }
}

async function download(url, onProgress) {
  const response = await fetch(url)
  if (!response.ok || !response.body) throw new Error(`A speech model could not download (HTTP ${response.status}).`)
  const total = Number(response.headers.get("content-length")) || 0
  const reader = response.body.getReader()
  // Known size: written straight into one buffer (no second copy of a 650 MB file).
  const whole = total ? new Uint8Array(total) : null
  const parts = []
  let loaded = 0
  let filled = 0 // bytes of `whole` written
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    if (whole && !parts.length && loaded + value.length <= total) {
      whole.set(value, loaded)
      filled += value.length
    } else {
      parts.push(value)
    }
    loaded += value.length
    onProgress?.(loaded, total)
  }
  if (whole && loaded === total) return whole
  // Unknown (or wrong) size: join the pieces.
  if (filled) parts.unshift(whole.subarray(0, filled))
  const bytes = new Uint8Array(loaded)
  let offset = 0
  for (const part of parts) {
    bytes.set(part, offset)
    offset += part.length
  }
  return bytes
}

// url (pinned to a revision, so it never changes) -> its bytes. onProgress(loaded, total).
export async function modelBytes(url, { cacheName, onProgress } = {}) {
  let cache = null
  try {
    if (typeof caches !== "undefined") cache = await caches.open(cacheName)
  } catch {
    cache = null
  }
  if (cache) {
    const hit = await cache.match(url).catch(() => null)
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer())
      onProgress?.(bytes.length, bytes.length)
      return bytes
    }
  } else {
    const hit = await dbGet(url).catch(() => null)
    if (hit) {
      const bytes = new Uint8Array(hit instanceof Blob ? await hit.arrayBuffer() : hit)
      onProgress?.(bytes.length, bytes.length)
      return bytes
    }
  }
  const bytes = await download(url, onProgress)
  // Stored in the background (a full disk only means downloading again next time).
  if (cache) cache.put(url, new Response(new Blob([bytes]))).catch(() => {})
  else dbPut(url, new Blob([bytes])).catch(() => {})
  return bytes
}
