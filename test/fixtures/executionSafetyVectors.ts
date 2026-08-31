export const PATH_REDACTION_VECTORS = [
  {
    input: '读取 /Users/private/source/.env 后失败',
    expected: '读取 [本机路径已隐藏] 后失败',
  },
  {
    input: '失败于 /tmp/agent-company/run-1/src/index.ts:12',
    expected: '失败于 [本机路径已隐藏]:12',
  },
  {
    input: '路径=file:///Users/private/source/.env，请检查',
    expected: '路径=[本机路径已隐藏]，请检查',
  },
  {
    input: '失败于 C:\\Users\\private\\worktrees\\run-1\\src\\index.ts',
    expected: '失败于 [本机路径已隐藏]',
  },
  {
    input: '查看 https://example.com/a/b?x=/Users/private/source 和 /Users/private/source',
    expected: '查看 https://example.com/a/b?x=/Users/private/source 和 [本机路径已隐藏]',
  },
] as const;
