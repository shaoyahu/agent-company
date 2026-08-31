export abstract class ExecutionError extends Error {
  protected constructor(
    readonly statusCode: 400 | 404 | 409 | 500,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ExecutionValidationError extends ExecutionError {
  constructor(message: string, options?: ErrorOptions) {
    super(400, message, options);
  }
}

export class RepositoryNotGitError extends ExecutionValidationError {
  readonly code = 'REPOSITORY_NOT_GIT';

  constructor(message = '不是 Git 仓库', options?: ErrorOptions) {
    super(message, options);
  }
}

export class ExecutionNotFoundError extends ExecutionError {
  constructor(message: string, options?: ErrorOptions) {
    super(404, message, options);
  }
}

export class ExecutionConflictError extends ExecutionError {
  constructor(message: string, options?: ErrorOptions) {
    super(409, message, options);
  }
}

export class ParallelMergeConflictError extends ExecutionConflictError {
  readonly code = 'PARALLEL_MERGE_CONFLICT';

  constructor(
    message: string,
    readonly sourceHandle: string,
    readonly managedBranch: string,
    readonly worktreePath: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

export class RepositoryNotBoundError extends ExecutionConflictError {
  readonly code = 'REPOSITORY_NOT_BOUND';

  constructor(options?: ErrorOptions) {
    super('请先绑定代码仓库', options);
  }
}

export class ExecutionSecurityError extends ExecutionError {
  constructor(message: string, options?: ErrorOptions) {
    super(409, message, options);
  }
}

export class ExecutionInternalError extends ExecutionError {
  constructor(message: string, options?: ErrorOptions) {
    super(500, message, options);
  }
}
