// Lazy per-channel JSON caches, outside the directory watched by the host TUI.
import { randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"

export function cachePaths(channel: string) {
  const root = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode")
  return {
    directory: join(root, "plugin-cache", "trin4ik.changelog", channel),
    legacy: (key: string) => join(root, channel, "tui", `plugin.trin4ik.changelog.${key}.json`),
  }
}

export function cacheFile<T>(
  paths: ReturnType<typeof cachePaths>,
  key: string,
  decode: (raw: unknown) => T | undefined,
  merge: (current: T | undefined, old: T) => T,
) {
  const file = join(paths.directory, `${key}.json`)
  const legacy = paths.legacy(key)
  let value: T | undefined
  let stamp: bigint | undefined
  let migrated = false
  const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT"
  async function read(path: string) {
    try {
      return decode(JSON.parse(await readFile(path, "utf8")))
    } catch (error) {
      if (!(error instanceof SyntaxError) && !missing(error)) throw error
    }
  }
  async function write(next: T) {
    await mkdir(paths.directory, { recursive: true, mode: 0o700 })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, JSON.stringify(next), { flag: "wx", mode: 0o600 })
      await rename(temp, file)
    } catch (error) {
      await rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
  async function open() {
    const info = await stat(file, { bigint: true }).catch((error) => {
      if (!missing(error)) throw error
    })
    const next = info?.mtimeNs ?? 0n
    if (next !== stamp) value = await read(file)
    stamp = next
    if (migrated) return
    const old = await read(legacy)
    if (old) {
      value = merge(await read(file), old)
      await write(value)
      if (!(await read(file))) return
      await rm(legacy, { force: true })
    }
    migrated = true
  }
  return {
    read: () => value,
    open: () => open().catch(() => {}),
    async update(change: (current: T | undefined) => T | undefined) {
      const next = change((await read(file)) ?? value)
      if (next === undefined) return
      await write(next)
      value = next
    },
  }
}
