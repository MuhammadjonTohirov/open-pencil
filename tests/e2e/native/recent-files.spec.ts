import { strict as assert } from 'node:assert'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { invokeNative, invokeNativeBytes } from '#tests/helpers/tauri/invoke'

const fixture = join(process.cwd(), 'tests', 'fixtures', 'gold-preview.fig')
// A .fig file is a zip archive.
const ZIP_SIGNATURE = [0x50, 0x4b, 0x03, 0x04]

describe('recent file thumbnails', () => {
  it('reads a .fig file the way the thumbnail loader does', async () => {
    const info = await invokeNative<{ size: number }>('plugin:fs|stat', { path: fixture })
    assert.ok(info.size > 0, 'stat returned no size')

    const rid = await invokeNative<number>('plugin:fs|open', {
      path: fixture,
      options: { read: true }
    })
    try {
      const handle = await invokeNative<{ size: number }>('plugin:fs|fstat', { rid })
      assert.equal(handle.size, info.size)
      await invokeNative('plugin:fs|seek', { rid, offset: 0, whence: 0 })
      // The plugin appends the byte count as a big-endian u64 after the data.
      const read = await invokeNativeBytes('plugin:fs|read', { rid, len: ZIP_SIGNATURE.length })
      assert.deepEqual(read.slice(0, -8), ZIP_SIGNATURE)
      assert.equal(read.at(-1), ZIP_SIGNATURE.length)
    } finally {
      await invokeNative('plugin:resources|close', { rid })
    }
  })

  it('embeds an updated design thumbnail and displays it on its Recent files card', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'openpencil-thumbnail-'))
    const name = 'Card thumbnail.openpencil'
    const path = join(dir, name)
    try {
      await browser.waitUntil(() =>
        browser.execute(() => {
          const design = [...document.querySelectorAll('button')].find(
            (button) => button.textContent?.trim() === 'Design'
          )
          design?.click()
          return !!design
        })
      )
      await browser.waitUntil(() =>
        browser.execute(
          () => !!document.querySelector('[data-test-id="canvas-element"][data-ready="1"]')
        )
      )
      const shapeId = await browser.execute(async (path) => {
        const store = window.openPencil?.getStore?.()
        if (!store) throw new Error('Design did not open')
        const id = store.createShape('RECTANGLE', 10, 10, 80, 80)
        if (!(await store.saveFigFileToPath(path))) throw new Error('Save failed')
        return id
      }, path)
      const first = await invokeNativeBytes('read_openpencil_thumbnail', { path })
      assert.ok(first.length > 0)
      await browser.execute(
        async (id, path) => {
          const store = window.openPencil?.getStore?.()
          if (!store) throw new Error('Design is missing')
          store.graph.updateNode(id, {
            fills: [{ type: 'SOLID', color: { r: 1, g: 0, b: 0, a: 1 }, opacity: 1, visible: true }]
          })
          if (!(await store.saveFigFileToPath(path))) throw new Error('Second save failed')
        },
        shapeId,
        path
      )
      const second = await invokeNativeBytes('read_openpencil_thumbnail', { path })
      assert.notDeepEqual(second, first)
      await browser.execute(() => {
        const home = document.querySelector('[data-test-id="tabbar-tab"][aria-label="Home"]')
        if (!home) throw new Error('Home tab is missing')
        home.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }))
      })
      await browser.waitUntil(
        () =>
          browser.execute((name) => {
            const card = [...document.querySelectorAll('[data-slot="document-entry"]')].find(
              (entry) => entry.querySelector('[data-slot="name"]')?.textContent === name
            )
            const image = card?.querySelector('img')
            return image?.naturalWidth === 800 && image.naturalHeight === 450
          }, name),
        { timeoutMsg: 'Recent files did not display the saved thumbnail' }
      )
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
