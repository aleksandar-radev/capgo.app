import { describe, expect, it } from 'bun:test'
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import AdmZip from 'adm-zip'
import { buildZipBufferParallel, computeCrc32, zipFolderParallel } from '../../src/shared/parallel-zip'
import { zipFile } from '../../src/utils'

describe('async parallel zip compression', () => {
  it('computes standard IEEE 802.3 CRC32 values', () => {
    expect(computeCrc32(Buffer.alloc(0))).toBe(0x00000000)
    expect(computeCrc32(Buffer.from('123456789', 'ascii'))).toBe(0xCBF43926)
    expect(computeCrc32(Buffer.from('hello', 'ascii'))).toBe(0x3610A686)
  })

  it('produces AdmZip- and unzip-compatible archives with nested dirs, empty files, UTF-8 names, and binary payloads', async () => {
    const root = await mkdtemp(join(tmpdir(), 'capgo-parallel-zip-'))
    try {
      const srcDir = join(root, 'web')
      await mkdir(join(srcDir, 'assets', 'nested', 'empty-dir'), { recursive: true })
      await mkdir(join(srcDir, 'i18n', 'café'), { recursive: true })

      const files = new Map<string, Buffer>([
        ['index.html', Buffer.from('<!doctype html><html><body>Capgo</body></html>', 'utf-8')],
        ['empty.txt', Buffer.alloc(0)],
        ['assets/app.js', Buffer.from('console.log("capgo-parallel-zip");\n'.repeat(500), 'utf-8')],
        ['assets/nested/random.bin', randomBytes(24 * 1024)],
        ['i18n/café/résumé.json', Buffer.from('{"ok":true,"label":"héllo"}\n', 'utf-8')],
      ])

      for (const [relPath, content] of files) {
        await writeFile(join(srcDir, relPath), content)
      }

      const zipBuf = await zipFile(srcDir)
      const parsed = new AdmZip(zipBuf)
      const entries = parsed.getEntries()

      // Every entry path must be POSIX compliant (no backslashes).
      for (const entry of entries) {
        expect(entry.entryName).not.toContain('\\')
      }

      // Empty directory is preserved.
      const emptyDirEntry = parsed.getEntry('assets/nested/empty-dir/')
      expect(emptyDirEntry).not.toBeNull()
      expect(emptyDirEntry!.isDirectory).toBe(true)
      expect(emptyDirEntry!.header.method).toBe(0)

      // Every file unpacks bit-identically with valid CRC32 and expected method.
      for (const [relPath, expectedBytes] of files) {
        const entry = parsed.getEntry(relPath)
        expect(entry).not.toBeNull()
        expect(entry!.isDirectory).toBe(false)
        expect(entry!.getData()).toEqual(expectedBytes)
        expect(entry!.header.method).toBe(expectedBytes.length === 0 ? 0 : 8)
      }

      // Verify with system `unzip -t` when available.
      const unzipCheck = spawnSync('unzip', ['-v'], { encoding: 'utf-8' })
      if (unzipCheck.status === 0) {
        const zipPath = join(root, 'out.zip')
        await writeFile(zipPath, zipBuf)
        const testRes = spawnSync('unzip', ['-t', zipPath], { encoding: 'utf-8' })
        expect(testRes.status).toBe(0)
      }
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('normalizes Windows separators and supports STORE mode and custom POSIX attributes', async () => {
    const payload = Buffer.from('pre-compressed-or-encrypted-bytes')
    const zipBuf = await buildZipBufferParallel([
      { name: 'dir\\sub\\file.txt', data: Buffer.from('hello windows path', 'utf-8') },
      { name: 'files/0', data: payload, store: true },
      {
        name: 'Frameworks/Foo.framework/Current',
        data: Buffer.from('A', 'utf-8'),
        madeBy: (3 << 8) | 20,
        externalAttr: ((0o120755 & 0xFFFF) << 16) >>> 0,
      },
    ])

    const parsed = new AdmZip(zipBuf)
    expect(parsed.getEntry('dir/sub/file.txt')?.getData().toString('utf-8')).toBe('hello windows path')
    const stored = parsed.getEntry('files/0')
    expect(stored?.header.method).toBe(0)
    expect(stored?.getData()).toEqual(payload)
    const link = parsed.getEntry('Frameworks/Foo.framework/Current')
    expect(link?.header.made >>> 8).toBe(3)
    expect((link?.header.attr >>> 16) & 0o170000).toBe(0o120000)
    expect(link?.getData().toString('utf-8')).toBe('A')
  })

  it('does not recurse infinitely on directory symlink cycles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'capgo-zip-cycle-'))
    try {
      await mkdir(join(root, 'sub'), { recursive: true })
      await writeFile(join(root, 'sub', 'a.txt'), 'ok')
      await symlink(root, join(root, 'sub', 'loop'))

      const zipBuf = await zipFolderParallel(root)
      const parsed = new AdmZip(zipBuf)
      expect(parsed.getEntry('sub/a.txt')?.getData().toString('utf-8')).toBe('ok')
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('archives sibling directory symlink aliases under both paths while still breaking true cycles', async () => {
    const root = await mkdtemp(join(tmpdir(), 'capgo-zip-alias-'))
    try {
      await mkdir(join(root, 'z-assets'), { recursive: true })
      await writeFile(join(root, 'z-assets', 'app.js'), 'console.log(1)')
      await symlink(join(root, 'z-assets'), join(root, 'a-assets'))
      await symlink(root, join(root, 'z-assets', 'loop'))

      const zipBuf = await zipFolderParallel(root)
      const parsed = new AdmZip(zipBuf)
      expect(parsed.getEntry('a-assets/app.js')?.getData().toString('utf-8')).toBe('console.log(1)')
      expect(parsed.getEntry('z-assets/app.js')?.getData().toString('utf-8')).toBe('console.log(1)')
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it('uses STORE (method 0) for pre-compressed media/archive formats and DEFLATE (method 8) for compressible files with valid CRC32', async () => {
    const precompressedExts = [
      '.png',
      '.jpg',
      '.jpeg',
      '.webp',
      '.gif',
      '.avif',
      '.woff2',
      '.mp4',
      '.mov',
      '.webm',
      '.mp3',
      '.aac',
      '.ogg',
      '.m4a',
      '.flac',
      '.zip',
      '.jar',
      '.aar',
      '.gz',
      '.br',
      '.7z',
      '.PNG',
      '.JPG',
    ]

    const payloads = new Map<string, Buffer>()
    const inputs = precompressedExts.map((ext, i) => {
      const name = `media/asset-${i}${ext}`
      const data = randomBytes(4096 + i * 37)
      payloads.set(name, data)
      return { name, data }
    })

    const compressibleFiles: Array<[string, Buffer]> = [
      ['app/main.js', Buffer.from('console.log("capgo");\n'.repeat(200), 'utf-8')],
      ['app/style.css', Buffer.from('body { color: #fff; }\n'.repeat(200), 'utf-8')],
      ['app/index.html', Buffer.from('<!doctype html><html><body>Hi</body></html>', 'utf-8')],
      ['app/dir.png/readme.txt', Buffer.from('extension belongs to parent dir, not file\n'.repeat(20), 'utf-8')],
      ['native/NoExtensionBinary', randomBytes(2048)],
      ['override/deflated.png', Buffer.from('forced-deflate-payload-'.repeat(50), 'utf-8')],
    ]
    for (const [name, data] of compressibleFiles) {
      payloads.set(name, data)
      inputs.push({
        name,
        data,
        ...(name === 'override/deflated.png' ? { store: false } : {}),
      })
    }

    const zipBuf = await buildZipBufferParallel(inputs)
    const parsed = new AdmZip(zipBuf)

    for (const ext of precompressedExts) {
      const idx = precompressedExts.indexOf(ext)
      const name = `media/asset-${idx}${ext}`
      const entry = parsed.getEntry(name)
      const expected = payloads.get(name)!
      expect(entry).not.toBeNull()
      expect(entry!.header.method).toBe(0)
      expect(entry!.header.size).toBe(expected.length)
      expect(entry!.header.compressedSize).toBe(expected.length)
      expect(entry!.header.crc >>> 0).toBe(computeCrc32(expected))
      expect(entry!.getData()).toEqual(expected)
    }

    for (const [name, expected] of compressibleFiles) {
      const entry = parsed.getEntry(name)
      expect(entry).not.toBeNull()
      expect(entry!.header.method).toBe(8)
      expect(entry!.header.size).toBe(expected.length)
      expect(entry!.header.crc >>> 0).toBe(computeCrc32(expected))
      expect(entry!.getData()).toEqual(expected)
    }

    // Verify with system `unzip -t` when available.
    const unzipCheck = spawnSync('unzip', ['-v'], { encoding: 'utf-8' })
    if (unzipCheck.status === 0) {
      const root = await mkdtemp(join(tmpdir(), 'capgo-store-zip-'))
      try {
        const zipPath = join(root, 'mixed.zip')
        await writeFile(zipPath, zipBuf)
        const testRes = spawnSync('unzip', ['-t', zipPath], { encoding: 'utf-8' })
        expect(testRes.status).toBe(0)
      }
      finally {
        await rm(root, { recursive: true, force: true })
      }
    }
  })

  it('zipFolderParallel uses STORE for pre-compressed files, DEFLATE for text, and handles file/dir symlinks', async () => {
    const root = await mkdtemp(join(tmpdir(), 'capgo-zip-folder-store-'))
    try {
      await mkdir(join(root, 'assets', 'nested'), { recursive: true })
      const pngData = randomBytes(8192)
      const woffData = randomBytes(4096)
      const jsData = Buffer.from('export const ok = true;\n'.repeat(100), 'utf-8')
      const emptyPng = Buffer.alloc(0)

      await writeFile(join(root, 'assets', 'logo.png'), pngData)
      await writeFile(join(root, 'assets', 'nested', 'font.woff2'), woffData)
      await writeFile(join(root, 'assets', 'empty.png'), emptyPng)
      await writeFile(join(root, 'app.js'), jsData)
      await symlink(join(root, 'app.js'), join(root, 'app-link.js'))

      const zipBuf = await zipFolderParallel(root)
      const parsed = new AdmZip(zipBuf)

      const logo = parsed.getEntry('assets/logo.png')
      expect(logo?.header.method).toBe(0)
      expect(logo?.header.crc >>> 0).toBe(computeCrc32(pngData))
      expect(logo?.getData()).toEqual(pngData)

      const font = parsed.getEntry('assets/nested/font.woff2')
      expect(font?.header.method).toBe(0)
      expect(font?.getData()).toEqual(woffData)

      const empty = parsed.getEntry('assets/empty.png')
      expect(empty?.header.method).toBe(0)
      expect(empty?.getData()).toEqual(emptyPng)

      const appJs = parsed.getEntry('app.js')
      expect(appJs?.header.method).toBe(8)
      expect(appJs?.getData()).toEqual(jsData)

      const linkedJs = parsed.getEntry('app-link.js')
      expect(linkedJs?.header.method).toBe(8)
      expect(linkedJs?.getData()).toEqual(jsData)
    }
    finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
