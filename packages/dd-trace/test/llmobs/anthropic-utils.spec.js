'use strict'

const assert = require('node:assert/strict')

const { appendMessage } = require('../../src/llmobs/plugins/anthropic/util')

describe('anthropic utils', () => {
  it('formats supported tool-result blocks and skips unknown blocks', () => {
    const messages = []

    appendMessage(messages, {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'tool-1',
        content: [
          { type: 'text', text: 'first' },
          { type: 'image' },
          { type: 'unknown' },
          { type: 'text', text: 'second' },
        ],
      }],
    })

    assert.deepStrictEqual(messages, [{
      content: '',
      role: 'user',
      toolResults: [{
        result: 'first,([IMAGE DETECTED]),second',
        toolId: 'tool-1',
        type: 'tool_result',
      }],
    }])
  })

  it('records server tool use and web search results without encrypted content', () => {
    const messages = []

    appendMessage(messages, {
      role: 'assistant',
      content: [
        { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'q' } },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [
            { type: 'web_search_result', url: 'https://a.test', title: 'A', encrypted_content: 'secret' },
            { type: 'web_search_result', url: 'https://b.test', title: '', encrypted_content: 'secret' },
          ],
        },
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_2',
          content: { type: 'web_search_tool_result_error', error_code: 'max_uses_exceeded' },
        },
      ],
    })

    assert.deepStrictEqual(messages, [
      {
        content: '',
        role: 'assistant',
        toolCalls: [{ name: 'web_search', arguments: { query: 'q' }, toolId: 'srvtoolu_1', type: 'server_tool_use' }],
      },
      {
        content: '',
        role: 'assistant',
        toolResults: [{
          result: '{"sources":[{"url":"https://a.test","title":"A"},{"url":"https://b.test"}]}',
          toolId: 'srvtoolu_1',
          type: 'tool_result',
        }],
      },
      {
        content: '',
        role: 'assistant',
        toolResults: [{
          result: '{"type":"web_search_tool_result_error","error_code":"max_uses_exceeded"}',
          toolId: 'srvtoolu_2',
          type: 'tool_result',
        }],
      },
    ])
  })

  it('summarizes web fetch results, capping page text and omitting binary documents', () => {
    const fetchResult = (id, source) => ({
      type: 'web_fetch_tool_result',
      tool_use_id: id,
      content: {
        type: 'web_fetch_result',
        url: 'https://a.test/doc',
        retrieved_at: '2026-11-25T10:00:00Z',
        content: { type: 'document', title: 'Doc', source },
      },
    })
    const messages = []

    appendMessage(messages, {
      role: 'user',
      content: [
        fetchResult('srvtoolu_1', { type: 'text', media_type: 'text/plain', data: 'y'.repeat(4096) }),
        fetchResult('srvtoolu_2', { type: 'text', media_type: 'text/plain', data: 'z'.repeat(4097) }),
        fetchResult('srvtoolu_3', { type: 'base64', media_type: 'application/pdf', data: 'J'.repeat(100_000) }),
        {
          type: 'web_fetch_tool_result',
          tool_use_id: 'srvtoolu_4',
          content: { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' },
        },
      ],
    })

    const page = { url: 'https://a.test/doc', retrieved_at: '2026-11-25T10:00:00Z', title: 'Doc' }
    assert.deepStrictEqual(messages.map(message => JSON.parse(message.toolResults[0].result)), [
      { ...page, text: 'y'.repeat(4096) },
      { ...page, text: 'z'.repeat(4096) },
      { ...page, document: '[document omitted: application/pdf]' },
      { type: 'web_fetch_tool_error', error_code: 'url_not_accessible' },
    ])
  })

  it('bounds code execution, bash and text editor results', () => {
    const result = (id, type, content) => ({ type, tool_use_id: id, content })
    const messages = []

    appendMessage(messages, {
      role: 'user',
      content: [
        result('srvtoolu_1', 'code_execution_tool_result', {
          type: 'code_execution_result',
          stdout: 'o'.repeat(4097),
          stderr: 'e'.repeat(4096),
          return_code: 0,
          content: [{ type: 'code_execution_output', file_id: 'file_1' }],
        }),
        result('srvtoolu_2', 'code_execution_tool_result', {
          type: 'encrypted_code_execution_result',
          encrypted_stdout: 'opaque',
          stderr: '',
          return_code: 0,
          content: [],
        }),
        result('srvtoolu_3', 'bash_code_execution_tool_result', {
          type: 'bash_code_execution_result',
          stdout: 'b'.repeat(5000),
          stderr: '',
          return_code: 1,
          content: [{ type: 'bash_code_execution_output', file_id: 'file_2' }],
        }),
        result('srvtoolu_4', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_view_result',
          content: 'v'.repeat(5000),
          file_type: 'text',
          num_lines: 1,
          start_line: 1,
          total_lines: 1,
        }),
        result('srvtoolu_5', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_view_result',
          content: 'JVBERi0x',
          file_type: 'pdf',
          num_lines: null,
          start_line: null,
          total_lines: null,
        }),
        result('srvtoolu_6', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_str_replace_result',
          lines: ['a'.repeat(4000), 'b'.repeat(96), 'c'],
          new_lines: 3,
          new_start: 1,
          old_lines: 1,
          old_start: 1,
        }),
        result('srvtoolu_7', 'code_execution_tool_result', {
          type: 'code_execution_tool_result_error',
          error_code: 'unavailable',
        }),
        result('srvtoolu_8', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_str_replace_result',
          lines: ['x'.repeat(20_000), 'y'],
          new_lines: 2,
          new_start: 1,
          old_lines: 1,
          old_start: 1,
        }),
        result('srvtoolu_9', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_view_result',
          content: 'w'.repeat(5000),
          num_lines: 1,
        }),
        result('srvtoolu_10', 'text_editor_code_execution_tool_result', {
          type: 'text_editor_code_execution_view_result',
          content: 'iVBORw0K',
          file_type: 'image',
        }),
      ],
    })

    assert.deepStrictEqual(messages.map(message => JSON.parse(message.toolResults[0].result)), [
      {
        type: 'code_execution_result',
        stdout: 'o'.repeat(4096),
        stderr: 'e'.repeat(4096),
        return_code: 0,
        content: [{ type: 'code_execution_output', file_id: 'file_1' }],
      },
      { type: 'encrypted_code_execution_result', stderr: '', return_code: 0, content: [] },
      {
        type: 'bash_code_execution_result',
        stdout: 'b'.repeat(4096),
        stderr: '',
        return_code: 1,
        content: [{ type: 'bash_code_execution_output', file_id: 'file_2' }],
      },
      {
        type: 'text_editor_code_execution_view_result',
        content: 'v'.repeat(4096),
        file_type: 'text',
        num_lines: 1,
        start_line: 1,
        total_lines: 1,
      },
      {
        type: 'text_editor_code_execution_view_result',
        content: '[document omitted: pdf]',
        file_type: 'pdf',
        num_lines: null,
        start_line: null,
        total_lines: null,
      },
      {
        type: 'text_editor_code_execution_str_replace_result',
        lines: ['a'.repeat(4000), 'b'.repeat(96)],
        new_lines: 3,
        new_start: 1,
        old_lines: 1,
        old_start: 1,
      },
      { type: 'code_execution_tool_result_error', error_code: 'unavailable' },
      {
        type: 'text_editor_code_execution_str_replace_result',
        lines: ['x'.repeat(4096)],
        new_lines: 2,
        new_start: 1,
        old_lines: 1,
        old_start: 1,
      },
      { type: 'text_editor_code_execution_view_result', content: 'w'.repeat(4096), num_lines: 1 },
      { type: 'text_editor_code_execution_view_result', content: '[document omitted: image]', file_type: 'image' },
    ])
  })
})
