import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ExecutionConflictError,
  ExecutionInternalError,
  ExecutionNotFoundError,
  ExecutionSecurityError,
  ExecutionValidationError,
} from '../../src/execution/domainErrors.js';

test('execution 领域错误携带固定 HTTP 状态并保留 cause', () => {
  const cause = new Error('底层原因');
  const errors = [
    new ExecutionValidationError('校验失败', { cause }),
    new ExecutionNotFoundError('资源不存在', { cause }),
    new ExecutionConflictError('状态冲突', { cause }),
    new ExecutionSecurityError('安全冲突', { cause }),
    new ExecutionInternalError('内部失败', { cause }),
  ];

  assert.deepEqual(
    errors.map((error) => error.statusCode),
    [400, 404, 409, 409, 500],
  );
  for (const error of errors) {
    assert.equal(error.cause, cause);
    assert.equal(error.name, error.constructor.name);
  }
});
