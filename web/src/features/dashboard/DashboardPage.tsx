import {
  Bot,
  BriefcaseBusiness,
  Cpu,
} from 'lucide-react';
import type { CompanyInfo, Project } from '../../api/client';
import { ChatInputBox } from '../../components/dashboard/ChatInputBox';
import { SectionHeader } from '../../components/ui/SectionHeader';
import { buildDashboardSummary } from './dashboardModel';
import './dashboard.css';

interface DashboardPageProps {
  company: CompanyInfo;
  projects: Project[];
  onProjectCreated: (id: string) => void | Promise<void>;
}

export function DashboardPage({
  company,
  projects,
  onProjectCreated,
}: DashboardPageProps) {
  const summary = buildDashboardSummary(company, projects);

  const stats = [
    {
      icon: <Bot size={16} />,
      value: summary.agentCount,
      label: '可用 Agent',
    },
    {
      icon: <Cpu size={16} />,
      value: summary.providerCount,
      label: 'LLM Provider',
    },
    {
      icon: <BriefcaseBusiness size={16} />,
      value: summary.activeProjectCount,
      label: '进行中项目',
    },
  ];

  return (
    <div className="dashboard-page dashboard-workbench">
      <div className="dashboard-command-zone">
        <div className="dashboard-opening">等你好久了，现在想推进什么？</div>
        <ChatInputBox company={company} onCreated={onProjectCreated} />
      </div>

      <section className="dashboard-section dashboard-metrics-panel">
        <SectionHeader eyebrow="运行" title="运行概况" count={3} />
        <div className="dashboard-metrics-strip">
          {stats.map((stat) => (
            <article className="dashboard-metric-cell" key={stat.label}>
              <div className="dashboard-metric-cell__icon">{stat.icon}</div>
              <div className="dashboard-metric-cell__value">{stat.value}</div>
              <div className="dashboard-metric-cell__label">{stat.label}</div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
}
