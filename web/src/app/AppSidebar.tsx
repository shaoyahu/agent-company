import { useEffect, useRef } from 'react';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';
import type { NavigationModel } from './navigation';

interface AppSidebarProps {
  companyName: string;
  model: NavigationModel;
  activeId: string;
  activeProjectId?: string;
  collapsed: boolean;
  mobileMode: boolean;
  mobileOpen: boolean;
  onToggleCollapse: () => void;
  onCloseMobile: () => void;
}

function sidebarFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), '
      + 'textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )).filter((element) => (
    element.closest('[inert], [aria-hidden="true"]') === null
    && element.getClientRects().length > 0
  ));
}

export function AppSidebar({
  companyName,
  model,
  activeId,
  activeProjectId,
  collapsed,
  mobileMode,
  mobileOpen,
  onToggleCollapse,
  onCloseMobile,
}: AppSidebarProps) {
  const sidebarRef = useRef<HTMLElement>(null);
  const onCloseMobileRef = useRef(onCloseMobile);
  onCloseMobileRef.current = onCloseMobile;

  useEffect(() => {
    if (!mobileOpen) return;
    const previousFocus = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const frame = window.requestAnimationFrame(() => {
      const sidebar = sidebarRef.current;
      const focusTarget = sidebar?.querySelector<HTMLElement>('[aria-current="page"]')
        ?? sidebar?.querySelector<HTMLElement>('button')
        ?? sidebar;
      focusTarget?.focus();
    });
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseMobileRef.current();
        return;
      }
      if (event.key !== 'Tab') return;

      const sidebar = sidebarRef.current;
      if (!sidebar) return;
      const focusables = sidebarFocusables(sidebar);
      if (focusables.length === 0) {
        event.preventDefault();
        sidebar.focus();
        return;
      }

      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !sidebar.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !sidebar.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener('keydown', handleKeyDown);
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [mobileOpen]);

  return (
    <>
      {mobileOpen && (
        <button
          className="app-sidebar-overlay"
          type="button"
          aria-label="关闭导航"
          onClick={onCloseMobile}
        />
      )}
      <aside
        ref={sidebarRef}
        id="app-sidebar-navigation"
        className="app-sidebar"
        data-mobile-open={mobileOpen}
        aria-label="应用导航"
        inert={mobileMode && !mobileOpen ? true : undefined}
        tabIndex={-1}
      >
        <div className="app-sidebar__brand">
            <img className="app-sidebar__mark" src="/app-icon.png" alt="" />
          <div className="app-sidebar__brand-copy">
            <div className="app-sidebar__brand-name">{companyName}</div>
            <div className="app-sidebar__brand-meta">公司操作系统</div>
          </div>
            {!collapsed && (
              <button
                className="app-sidebar__collapse"
                type="button"
                title="收起侧边栏"
                aria-label="收起侧边栏"
                onClick={onToggleCollapse}
              >
                <ChevronLeft size={15} />
              </button>
            )}
          <button
              className="app-sidebar__mobile-close"
            type="button"
            aria-label="关闭导航"
            onClick={onCloseMobile}
          >
            <X size={16} />
          </button>
        </div>

        <div className="app-sidebar__body">
          <section>
            <div className="app-sidebar__section-label">工作空间</div>
            <nav className="app-sidebar__nav app-sidebar__nav-rail" aria-label="主导航">
              {model.primary.map((item) => (
                <button
                  key={item.id}
                  className="app-sidebar__nav-item"
                  type="button"
                  aria-current={activeId === item.id ? 'page' : undefined}
                  aria-label={item.label}
                  title={collapsed ? item.label : undefined}
                  onClick={() => {
                    item.onSelect();
                    onCloseMobile();
                  }}
                >
                  <span className="app-sidebar__active-rail" aria-hidden="true" />
                  {item.icon}
                  <span className="app-sidebar__nav-label">{item.label}</span>
                </button>
              ))}
            </nav>
          </section>

          <section className="app-sidebar__projects-section">
            <div className="app-sidebar__section-label">最近项目</div>
            <div className="app-sidebar__projects">
              {model.recentProjects.length === 0 ? (
                <div className="app-sidebar__project-meta">暂无项目</div>
              ) : model.recentProjects.map((project) => (
                <button
                  key={project.id}
                  className="app-sidebar__project"
                  type="button"
                  aria-current={activeProjectId === project.id ? 'page' : undefined}
                  onClick={() => {
                    project.onSelect();
                    onCloseMobile();
                  }}
                >
                  <span className="app-sidebar__project-title">{project.label}</span>
                  <span className="app-sidebar__project-meta">
                    {project.phase} · {project.status}
                  </span>
                </button>
              ))}
            </div>
          </section>
        </div>
        {collapsed && (
          <div className="app-sidebar__expand-footer">
            <button
              className="app-sidebar__collapse"
              type="button"
              title="展开侧边栏"
              aria-label="展开侧边栏"
              onClick={onToggleCollapse}
            >
              <ChevronRight size={15} />
            </button>
          </div>
        )}
      </aside>
    </>
  );
}
