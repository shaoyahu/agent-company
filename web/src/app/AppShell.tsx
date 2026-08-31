import type { ReactNode } from 'react';
import type { AppRoute } from './routing';
import type { NavigationModel } from './navigation';
import { AppSidebar } from './AppSidebar';
import { AppTopbar } from './AppTopbar';
import './app-shell.css';

interface AppShellProps {
  route: AppRoute;
  companyName: string;
  connected: boolean;
  agentCount: number;
  providerCount: number;
  navigation: NavigationModel;
  sidebarCollapsed: boolean;
  mobileMode: boolean;
  mobileNavOpen: boolean;
  onToggleSidebar: () => void;
  onCloseMobileNav: () => void;
  onOpenMobileNav: () => void;
  onOpenCommand: () => void;
  onRefresh: () => void;
  children: ReactNode;
}

export function AppShell({
  route,
  companyName,
  connected,
  agentCount,
  providerCount,
  navigation,
  sidebarCollapsed,
  mobileMode,
  mobileNavOpen,
  onToggleSidebar,
  onCloseMobileNav,
  onOpenMobileNav,
  onOpenCommand,
  onRefresh,
  children,
}: AppShellProps) {
  const activeId = route.view === 'project' ? 'projects' : route.view;
  const activeProjectId = route.view === 'project' ? route.projectId : undefined;

  return (
    <div className="app-shell" data-sidebar-collapsed={sidebarCollapsed}>
      <a className="app-skip-link" href="#app-content">
        跳到主要内容
      </a>
      <AppSidebar
        companyName={companyName}
        model={navigation}
        activeId={activeId}
        activeProjectId={activeProjectId}
        collapsed={sidebarCollapsed}
        mobileMode={mobileMode}
        mobileOpen={mobileNavOpen}
        onToggleCollapse={onToggleSidebar}
        onCloseMobile={onCloseMobileNav}
      />
      <main className="app-main" inert={mobileNavOpen ? true : undefined}>
        <AppTopbar
          route={route}
          connected={connected}
          agentCount={agentCount}
          providerCount={providerCount}
          mobileNavOpen={mobileNavOpen}
          onOpenMobileNav={onOpenMobileNav}
          onOpenCommand={onOpenCommand}
          onRefresh={onRefresh}
        />
        <div className="app-shell__workbench" id="app-content" tabIndex={-1}>
          <div className="app-content" data-view={route.view}>{children}</div>
        </div>
      </main>
    </div>
  );
}
