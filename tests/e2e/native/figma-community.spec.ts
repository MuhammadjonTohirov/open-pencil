import { strict as assert } from 'node:assert'

import { invokeNative } from '#tests/helpers/tauri/invoke'

describe('native Figma Community window', () => {
  it('opens and reuses one directory window alongside the document', async () => {
    const windows = () => invokeNative<string[]>('plugin:window|get_all_windows')
    await invokeNative('open_figma_community', {
      url: 'https://www.figma.com/community/design-templates'
    })
    try {
      assert.ok((await windows()).includes('main'))
      await invokeNative('open_figma_community', { url: 'https://www.figma.com/community/plugins' })
      assert.equal((await windows()).filter((label) => label === 'figma-community').length, 1)
    } finally {
      await invokeNative('plugin:window|destroy', { label: 'figma-community' })
    }
    assert.ok((await windows()).includes('main'))
  })
})
