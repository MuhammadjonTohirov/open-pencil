import { expect, test } from '@playwright/test'

import { CanvasHelper } from '#tests/helpers/canvas'

test.beforeEach(async ({ context }) => {
  // Exercise the real new tab and its destination without depending on a third-party website.
  await context.route('https://www.figma.com/**', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<title>Figma Community</title>' })
  )
})

for (const width of [390, 1280]) {
  test(`Home opens Community files and searches the file directory at ${width}px`, async ({
    page,
    context
  }) => {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/?recent-files')
    if (width < 768) {
      await page.getByRole('button', { name: 'Recent', exact: true }).click()
      await page.getByRole('menuitem', { name: 'Community files' }).click()
    } else {
      await page.getByRole('button', { name: 'Community files', exact: true }).click()
    }
    const heading = page.getByRole('heading', { name: 'Community files' })
    await expect(heading).toBeVisible()
    await expect(page.getByRole('button', { name: /Open downloaded file/ })).toBeVisible()
    const search = page.getByRole('searchbox', { name: /Search files/ })
    await search.fill('USWDS')
    await expect(page.getByRole('button', { name: /USWDS Design Kit/ })).toBeVisible()
    await expect(page.getByRole('button', { name: /App Icon Template/ })).toHaveCount(0)
    const fileTab = context.waitForEvent('page')
    await page.getByRole('button', { name: /USWDS Design Kit/ }).click()
    await expect(await fileTab).toHaveURL(
      'https://www.figma.com/community/file/1440921849343185329'
    )
    await search.fill('wireframe kit')
    const resultTab = context.waitForEvent('page')
    await page.getByRole('button', { name: 'Search Figma Community' }).click()
    await expect(await resultTab).toHaveURL(
      (url) =>
        url.pathname === '/community/search' &&
        url.searchParams.get('resource_type') === 'files' &&
        url.searchParams.get('query') === 'wireframe kit'
    )
    await page.reload()
    await expect(heading).toBeVisible()
  })
}

test('canvas Plugins opens listings, remembers a plugin and searches the plugin directory', async ({
  page,
  context
}) => {
  await page.goto('/?test')
  const canvas = new CanvasHelper(page)
  await canvas.waitForInit()
  const plugins = page.getByRole('dialog', { name: 'Plugins' })
  const openPlugins = async () => {
    await canvas.canvas.click({ position: { x: 200, y: 140 }, button: 'right' })
    await page.getByRole('menuitem', { name: 'Plugins', exact: true }).click()
    await expect(plugins).toBeVisible()
  }
  await openPlugins()
  await expect(plugins.getByText('No recent plugins yet.')).toBeVisible()
  const iconify = plugins.getByRole('button', { name: 'Iconify', exact: true })
  const listing = context.waitForEvent('page')
  await iconify.click()
  await expect(await listing).toHaveURL('https://www.figma.com/community/plugin/735098390272716381')
  const recent = plugins.getByRole('region', { name: 'Recent plugins' })
  await expect(recent.getByRole('button', { name: 'Iconify' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(plugins).toBeHidden()
  await page.reload()
  await canvas.waitForInit()
  await openPlugins()
  await expect(recent.getByRole('button', { name: 'Iconify' })).toBeVisible()
  await expect(iconify).toHaveCount(1)
  const search = plugins.getByRole('searchbox')
  await search.fill('tokens')
  await expect(plugins.getByRole('button', { name: /Tokens Studio/ })).toBeVisible()
  await expect(iconify).toHaveCount(0)
  await search.fill('palette + contrast')
  const results = context.waitForEvent('page')
  await search.press('Enter')
  await expect(await results).toHaveURL(
    (url) =>
      url.pathname === '/community/search' &&
      url.searchParams.get('resource_type') === 'plugins' &&
      url.searchParams.get('query') === 'palette + contrast'
  )
  await search.fill('Iconify')
  await context.route('https://api.iconify.design/collections', (route) =>
    route.fulfill({ json: { lucide: { name: 'Lucide', total: 1 } } })
  )
  await context.route('https://api.iconify.design/search?**', (route) =>
    route.fulfill({ json: { icons: ['lucide:community-star'], total: 1, limit: 1 } })
  )
  await context.route('https://api.iconify.design/lucide.json?**', (route) =>
    route.fulfill({
      json: { prefix: 'lucide', icons: { 'community-star': { body: '<path d="M2 2h12v12H2z"/>' } } }
    })
  )
  await plugins.getByRole('button', { name: /Insert Icon/ }).click()
  const picker = page.getByRole('dialog', { name: 'Insert icon' })
  await expect(picker).toBeVisible()
  await picker.getByPlaceholder('Search icons...').fill('community-star')
  await picker.getByRole('option', { name: 'community-star', exact: true }).click()
  const placed = () =>
    page.evaluate(() => {
      const editor = window.openPencil?.getStore?.()
      return editor?.graph
        .getChildren(editor.state.currentPageId)
        .some((node) => node.type === 'FRAME' && node.name === 'community-star')
    })
  await expect.poll(placed).toBe(true)
  await canvas.undo()
  await expect.poll(placed).toBe(false)
})
