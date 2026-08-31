import type {
  ExecutionCapability,
  ExecutionPermission,
  PermissionDecision,
} from '../../api/client';
import { Select, type SelectOption } from '../../components/ui/Select';
import {
  getEnforcementMeta,
  groupPermissionRows,
} from './executionModel';

const DECISION_OPTIONS: SelectOption[] = [
  { value: 'allow', label: '允许' },
  { value: 'ask', label: '每次询问' },
  { value: 'deny', label: '禁止' },
];

const DECISION_OPTIONS_WITHOUT_ASK: SelectOption[] = [
  { value: 'allow', label: '允许' },
  { value: 'deny', label: '禁止' },
];

const ENFORCEMENT_LEVELS: Array<ExecutionCapability['enforcement']> = [
  'enforced',
  'delegated',
  'audited',
];

interface PermissionPolicyEditorProps {
  permissions: Readonly<Record<string, PermissionDecision>>;
  availablePermissions: readonly string[];
  capabilities: Readonly<Record<string, ExecutionCapability>>;
  enabled?: boolean;
  disabled?: boolean;
  pendingPermissions?: ReadonlySet<string>;
  onChange: (
    permission: ExecutionPermission,
    decision: PermissionDecision,
  ) => void;
}

export function PermissionPolicyEditor({
  permissions,
  availablePermissions,
  capabilities,
  enabled = true,
  disabled = false,
  pendingPermissions = new Set(),
  onChange,
}: PermissionPolicyEditorProps) {
  const groups = groupPermissionRows(
    permissions,
    capabilities,
    availablePermissions,
  );

  return (
    <section
      className="execution-policy"
      aria-labelledby="execution-policy-title"
    >
      <div className="execution-section-heading">
        <div>
          <div className="execution-eyebrow">权限</div>
          <h3 id="execution-policy-title">执行权限</h3>
        </div>
        <span>{enabled ? '每项独立生效' : '尚未启用'}</span>
      </div>

      <div
        className="execution-enforcement-legend"
        aria-label="执行强度说明：强制执行、委托执行、审计记录"
      >
        {ENFORCEMENT_LEVELS.map((level) => {
          const meta = getEnforcementMeta(level);
          return (
            <span key={level} title={meta.description}>
              <strong>{meta.label}</strong>
              <small>{level}</small>
            </span>
          );
        })}
      </div>

      <div className="execution-policy-groups">
        {groups.map(group => (
          group.rows.length > 0 && (
            <section className="execution-policy-group" key={group.id}>
              <h4>{group.label}</h4>
              <div className="execution-policy-rows">
                {group.rows.map(row => {
                  const strength = getEnforcementMeta(row.enforcement);
                  return (
                    <div className="execution-policy-row" key={row.permission}>
                      <div className="execution-policy-row__copy">
                        <div>
                          <strong>{row.label}</strong>
                          <span title={strength.description}>
                            {strength.label}
                          </span>
                        </div>
                        <p>{row.description}</p>
                        {!row.supportsAsk && (
                          <p className="execution-policy-row__notice">
                            {row.askUnsupported && '历史“每次询问”策略已按禁止处理；'}
                            该能力暂不支持逐次询问
                          </p>
                        )}
                        <code>{row.permission}</code>
                      </div>
                      <Select
                        aria-label={`${row.label}权限`}
                        value={row.decision}
                        options={row.supportsAsk
                          ? DECISION_OPTIONS
                          : DECISION_OPTIONS_WITHOUT_ASK}
                        disabled={
                          disabled
                          || row.readOnly
                          || pendingPermissions.has(row.permission)
                        }
                        size="sm"
                        onChange={(value) => {
                          if (row.readOnly) return;
                          onChange(
                            row.permission as ExecutionPermission,
                            value as PermissionDecision,
                          );
                        }}
                      />
                    </div>
                  );
                })}
              </div>
            </section>
          )
        ))}
      </div>
    </section>
  );
}
