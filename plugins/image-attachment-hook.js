import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, extname, join } from "node:path"

const lastCleanupByDir = new Map()
const CLEANUP_INTERVAL = 10 * 60 * 1000
const MAX_AGE = 60 * 60 * 1000

function isImagePart(part) {
  if (!part || typeof part !== "object") return false
  if (part.type === "image") return true
  if (part.type !== "file") return false
  if (typeof part.mime === "string" && part.mime.startsWith("image/")) return true
  const fileName = typeof part.filename === "string" ? part.filename : typeof part.name === "string" ? part.name : ""
  return /\.(png|jpe?g|gif|bmp|webp|svg|ico|tiff?|heic)$/i.test(fileName)
}

function decodeDataUrl(url) {
  const match = url.match(/^data:([^;,]+)(?:;[^,]*)?;base64,(.+)$/)
  if (!match) return null
  return { mime: match[1], data: Buffer.from(match[2], "base64") }
}

function extFromMime(mime) {
  return {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/svg+xml": ".svg",
    "image/bmp": ".bmp",
  }[mime] ?? ".png"
}

function sanitizeFilename(name) {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_")
}

function cleanupAllSessions(saveDir) {
  const now = Date.now()
  const lastCleanup = lastCleanupByDir.get(saveDir) ?? 0
  if (now - lastCleanup < CLEANUP_INTERVAL) return
  lastCleanupByDir.set(saveDir, now)

  try {
    for (const entry of readdirSync(saveDir, { withFileTypes: true })) {
      const entryPath = join(saveDir, entry.name)
      if (!entry.isDirectory()) {
        if (entry.name !== ".gitignore" && now - statSync(entryPath).mtimeMs > MAX_AGE) unlinkSync(entryPath)
        continue
      }

      let isEmpty = true
      let allRemoved = true
      for (const file of readdirSync(entryPath)) {
        isEmpty = false
        const filePath = join(entryPath, file)
        try {
          if (now - statSync(filePath).mtimeMs > MAX_AGE) {
            unlinkSync(filePath)
          } else {
            allRemoved = false
          }
        } catch {
          allRemoved = false
        }
      }
      if (!isEmpty && allRemoved) {
        try {
          rmdirSync(entryPath)
        } catch {}
      }
    }
  } catch {}
}

function writeUniqueFile(dir, name, data, log) {
  const ext = extname(name)
  const base = basename(name, ext) || name
  let candidate = join(dir, name)
  if (existsSync(candidate)) return candidate

  for (let attempt = 0; attempt < 1000; attempt++) {
    try {
      writeFileSync(candidate, data, { flag: "wx" })
      return candidate
    } catch (error) {
      if (error?.code !== "EEXIST") {
        log(`failed to save image: ${error}`)
        return null
      }
      candidate = join(dir, `${base}-${attempt + 1}${ext}`)
    }
  }

  log("failed to save image: max attempts reached")
  return null
}

function processImageAttachments(messages, workDir, log) {
  const messagesWithImages = messages
    .filter((message) => message && typeof message === "object" && Array.isArray(message.parts))
    .map((message) => ({ message, imageParts: message.parts.filter(isImagePart) }))
    .filter((entry) => entry.imageParts.length > 0)

  const saveDir = join(workDir, ".opencode", "images")
  if (messagesWithImages.length === 0) {
    if (existsSync(saveDir)) cleanupAllSessions(saveDir)
    return
  }

  try {
    mkdirSync(saveDir, { recursive: true })
    const gitignorePath = join(saveDir, ".gitignore")
    if (!existsSync(gitignorePath)) writeFileSync(gitignorePath, "*\n!.gitignore\n")
  } catch (error) {
    log(`failed to create image directory: ${error}`)
  }

  cleanupAllSessions(saveDir)

  for (const { message, imageParts } of messagesWithImages) {
    const sessionID = typeof message.info?.sessionID === "string" ? message.info.sessionID : undefined
    const targetDir = sessionID ? join(saveDir, sanitizeFilename(sessionID)) : saveDir
    try {
      mkdirSync(targetDir, { recursive: true })
    } catch (error) {
      log(`failed to create session image directory: ${error}`)
    }

    const savedPaths = []
    for (const part of imageParts) {
      const url = typeof part.url === "string" ? part.url : typeof part.dataUrl === "string" ? part.dataUrl : undefined
      const decoded = url ? decodeDataUrl(url) : null
      if (!decoded) continue

      const filename = typeof part.filename === "string" ? part.filename : typeof part.name === "string" ? part.name : undefined
      const sanitizedFilename = filename ? sanitizeFilename(filename) : undefined
      const baseName = sanitizedFilename ? sanitizedFilename.replace(/\.[^.]+$/, "") || "image" : "image"
      const ext = sanitizedFilename ? extname(sanitizedFilename) || extFromMime(decoded.mime) : extFromMime(decoded.mime)
      const hash = createHash("sha1").update(decoded.data).digest("hex").slice(0, 8)
      const filePath = writeUniqueFile(targetDir, `${baseName}-${hash}${ext}`, decoded.data, log)
      if (filePath) savedPaths.push(filePath)
    }

    const pathsText = savedPaths.length > 0 ? ` Saved to: ${savedPaths.join(", ")}.` : " Could not save the image bytes to disk."
    message.parts = message.parts.filter((part) => !isImagePart(part)).concat([
      {
        type: "text",
        text: `[Image attachment detected.${pathsText} If the user wants anything that requires reading, seeing, OCR, describing, or analyzing this image, you MUST delegate to Observer with the saved path(s).]`,
      },
    ])
  }
}

const server = async ({ directory }) => {
  const log = (message) => console.error(`[opencode-orchestrator:image-hook] ${message}`)
  return {
    "experimental.chat.messages.transform": async (_input, output) => {
      const messages = Array.isArray(output.messages) ? output.messages : []
      processImageAttachments(messages, directory, log)
    },
  }
}

export default { id: "opencode-orchestrator-image-attachment-hook", server }
