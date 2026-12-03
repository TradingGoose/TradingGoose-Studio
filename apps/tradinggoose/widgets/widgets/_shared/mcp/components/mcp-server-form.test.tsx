/** @vitest-environment jsdom */

import { act, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { createDefaultMcpServerFormData } from '@/widgets/widgets/_shared/mcp/utils'
import { McpServerForm } from './mcp-server-form'

it('requires a valid URL to enable a server and allows disabling an invalid active server', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('PointerEvent', MouseEvent)
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  function Form() {
    const [formData, setFormData] = useState({
      ...createDefaultMcpServerFormData(),
      enabled: false,
    })
    return (
      <McpServerForm
        formData={formData}
        setFormData={setFormData}
        workspaceId='workspace-1'
        testResult={null}
        isTestingConnection={false}
        clearTestResult={() => {}}
      />
    )
  }
  async function enterUrl(value: string) {
    await act(async () => {
      const input = container.querySelector<HTMLInputElement>('#server-url')!
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
  }
  try {
    await act(async () => root.render(<Form />))
    const enabled = container.querySelector<HTMLButtonElement>('#server-enabled')!
    const url = container.querySelector<HTMLInputElement>('#server-url')!
    expect(enabled).toBeDisabled()
    expect(url).not.toHaveAttribute('aria-invalid')
    expect(container.querySelector('[role="alert"]')).toBeNull()

    await enterUrl('not-a-url')
    expect(enabled).toBeDisabled()
    expect(url).toHaveAttribute('aria-invalid', 'true')
    expect(container.querySelector('#server-url-error')).toHaveTextContent('Invalid URL format')

    for (const value of ['https://mcp.example.com', 'https://{{MCP_HOST}}/mcp', '{{MCP_URL}}']) {
      await enterUrl(value)
      expect(enabled).not.toBeDisabled()
      expect(url).not.toHaveAttribute('aria-invalid')
    }
    await act(async () => enabled.click())
    expect(enabled).toHaveAttribute('aria-checked', 'true')

    await enterUrl('')
    expect(enabled).not.toBeDisabled()
    expect(url).toHaveAttribute('aria-invalid', 'true')
    expect(container.querySelector('#server-url-error')).toHaveTextContent('URL is required')
    await act(async () => enabled.click())
    expect(enabled).toHaveAttribute('aria-checked', 'false')
    expect(enabled).toBeDisabled()
    expect(container.querySelector('[role="alert"]')).toBeNull()
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
