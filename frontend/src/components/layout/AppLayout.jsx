import { mutationTransportAvailable } from "../../app/confirmedRequest.js";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import Sidebar from "./Sidebar.jsx";
import { Modal } from "./Modal.jsx";
import { CommandPalette } from "./CommandPalette.jsx";
import { useToast } from "../../hooks/useToast.js";
import { usePreferences } from "../../hooks/usePreferences.js";
import {
  INTERFACE_DEFAULTS,
  PAGES,
} from "../../context/interfacePreferences.js";
import "./AppLayout.css";

const MOBILE_NAV = "(width < 48rem)";
const TABLET_NAV = "(48rem <= width < 73rem)";

function editableTarget(target) {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      Boolean(target.closest("input, textarea, select, [role='textbox']")))
  );
}

export function AppLayout({
  demo = false,
  pathFor,
  activePage,
  onNavigate,
  user,
  onLogout,
  onExitDemo,
  workspaceList,
  selectedWorkspaceId,
  workspaceLabel,
  onPrepareWorkspaces,
  onSelectWorkspace,
  children,
}) {
  const isAssistant = activePage === "assistant";
  const pageTitle =
    PAGES.find(({ id }) => id === activePage)?.title ?? "Documents";
  const preferences = usePreferences();
  const notify = useToast();
  const local = preferences?.interface ?? INTERFACE_DEFAULTS;
  const [tablet, setTablet] = useState(
    () => globalThis.matchMedia?.(TABLET_NAV).matches ?? false,
  );
  const collapsed = local.sidebarCollapsed ?? tablet;
  const [picker, setPicker] = useState(null);
  const canChangeTheme =
    (preferences?.status === "demo" ||
      (preferences?.status === "ready" && mutationTransportAvailable())) &&
    !preferences?.saving;
  const nextTheme = preferences?.theme === "dark" ? "light" : "dark";
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const layoutRef = useRef(null);
  const contentRef = useRef(null);
  const focusContent = useRef(false);
  const previousPage = useRef(activePage);
  const sidebarProps = {
    demo,
    pathFor,
    activePage,
    user,
    onLogout,
    onExitDemo,
  };

  useEffect(() => {
    const media = window.matchMedia?.(TABLET_NAV);
    if (!media) return;
    const sync = () => setTablet(media.matches);
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  const scope = preferences?.scope;
  useLayoutEffect(() => {
    setPicker(null);
    setMobileNavOpen(false);
  }, [scope]);

  useEffect(() => {
    function handleShortcut(event) {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        document.querySelector("dialog[open]")
      )
        return;
      const key = event.key.toLowerCase();
      if (
        (event.metaKey || event.ctrlKey) &&
        !event.altKey &&
        !event.shiftKey &&
        key === "k"
      ) {
        event.preventDefault();
        setPicker("command");
      } else if (
        event.altKey &&
        event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        (event.code === "KeyB" || key === "b") &&
        !editableTarget(event.target) &&
        !window.matchMedia?.(MOBILE_NAV).matches
      ) {
        event.preventDefault();
        preferences?.updateInterface("sidebarCollapsed", !collapsed);
      }
    }
    document.addEventListener("keydown", handleShortcut);
    return () => document.removeEventListener("keydown", handleShortcut);
  }, [preferences, collapsed]);

  useEffect(() => {
    const mobile = window.matchMedia?.(MOBILE_NAV);
    if (!mobile) return;
    function closeAtDesktop(event) {
      if (!event.matches) setMobileNavOpen(false);
    }
    mobile.addEventListener("change", closeAtDesktop);
    return () => mobile.removeEventListener("change", closeAtDesktop);
  }, []);

  useLayoutEffect(() => {
    const previous = previousPage.current;
    if (previous !== activePage && window.scrollY) window.scrollTo(0, 0);
    previousPage.current = activePage;
    if (previous !== activePage) {
      setMobileNavOpen(false);
      setPicker(null);
    }
    const animate =
      previous !== activePage &&
      local.animations &&
      !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const transition =
      animate &&
      contentRef.current.animate?.(
        [
          { opacity: 0.78, translate: "0 3px" },
          { opacity: 1, translate: "0 0" },
        ],
        { duration: 150, easing: "ease-out" },
      );
    if (focusContent.current || previous !== activePage) {
      contentRef.current.focus({ preventScroll: true });
      focusContent.current = false;
    }
    return () => transition?.cancel?.();
  }, [activePage, local.animations]);

  useLayoutEffect(() => {
    if (!isAssistant || !window.visualViewport) return;
    const viewport = window.visualViewport;
    const layout = layoutRef.current;

    function resize() {
      if (viewport.scale === 1) {
        layout.style.setProperty(
          "--assistant-viewport-height",
          `${viewport.height}px`,
        );
        layout.style.setProperty(
          "--assistant-viewport-offset",
          `${viewport.offsetTop}px`,
        );
      } else {
        layout.style.removeProperty("--assistant-viewport-height");
        layout.style.removeProperty("--assistant-viewport-offset");
      }
    }

    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
      layout.style.removeProperty("--assistant-viewport-height");
      layout.style.removeProperty("--assistant-viewport-offset");
    };
  }, [isAssistant]);

  function navigateFromDrawer(page) {
    focusContent.current = page !== activePage;
    setMobileNavOpen(false);
    onNavigate(page);
  }

  function openWorkspacePicker() {
    onPrepareWorkspaces?.();
    setPicker("workspace");
  }

  function choosePage(page) {
    setPicker(null);
    focusContent.current = page !== activePage;
    onNavigate(page);
  }

  let pickerItems = PAGES.map(({ id, title }) => ({
    id,
    title,
    detail: id === activePage ? "Current page" : "Page",
    run: () => choosePage(id),
  }));
  let pickerStatus = "";
  if (picker === "workspace") {
    pickerItems = (workspaceList?.items ?? []).map((item, index) => {
      const detail =
        item.document_type === "balance_sheet"
          ? "Balance sheet"
          : "Bank statement";
      return {
        id: item.id,
        title: local.privacy
          ? `Workspace ${index + 1}`
          : item.original_filename || item.name,
        detail,
        keywords: detail,
        current: item.id === selectedWorkspaceId,
        run: () => {
          setPicker(null);
          onSelectWorkspace?.(item.id, item);
        },
      };
    });
    if (["idle", "loading"].includes(workspaceList?.status))
      pickerStatus = "Loading workspaces…";
    else if (workspaceList?.status === "error") {
      pickerStatus = "Workspaces could not be loaded.";
      pickerItems = [
        {
          id: "retry",
          title: "Retry loading workspaces",
          run: () => workspaceList.refresh(),
        },
      ];
    } else if (workspaceList?.status === "signed-out")
      pickerStatus = "Your session has expired. Sign in again.";
    else if (workspaceList?.paged && pickerItems.length)
      pickerStatus = "Showing workspaces on the current library page.";
    else if (pickerItems.length === 0) {
      pickerStatus = "No saved workspaces.";
    }
  } else {
    if (onSelectWorkspace)
      pickerItems.push({
        id: "workspace",
        title: "Switch workspace",
        keywords: "document",
        run: openWorkspacePicker,
      });
    if (canChangeTheme)
      pickerItems.push({
        id: "theme",
        title: `Use ${nextTheme} mode`,
        keywords: "theme appearance",
        run: () => {
          setPicker(null);
          preferences.setAppearance(nextTheme);
        },
      });
    if (preferences)
      pickerItems.push({
        id: "privacy",
        title: local.privacy ? "Turn off Privacy mode" : "Turn on Privacy mode",
        keywords: "mask amounts",
        run: () => {
          preferences.updateInterface("privacy", !local.privacy);
          setPicker(null);
          notify(local.privacy ? "Privacy mode off." : "Privacy mode on.");
        },
      });
  }

  const menuButton = (
    <button
      type="button"
      className="fg-mobile-menu"
      aria-label="Open navigation"
      aria-haspopup="dialog"
      aria-expanded={mobileNavOpen}
      aria-controls={mobileNavOpen ? "fg-mobile-navigation" : undefined}
      onClick={() => setMobileNavOpen(true)}
    >
      <svg
        width="22"
        height="22"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M4 6h16M4 12h16M4 18h16" />
      </svg>
    </button>
  );

  return (
    <div
      ref={layoutRef}
      data-sidebar={collapsed ? "collapsed" : "expanded"}
      className={
        isAssistant ? "fg-app-layout fg-app-layout--assistant" : "fg-app-layout"
      }
    >
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar
        {...sidebarProps}
        onNavigate={onNavigate}
        collapsed={collapsed}
        onToggle={() =>
          preferences?.updateInterface("sidebarCollapsed", !collapsed)
        }
      />

      <div className="fg-main-area">
        <header className="fg-topbar">
          <div className="fg-topbar-inner">
            {menuButton}
            <p className="fg-topbar-page-info">
              {isAssistant ? "Assistant" : pageTitle}
            </p>
            <div className="fg-topbar-actions">
              {onSelectWorkspace && (
                <button
                  type="button"
                  className="fg-utility-button fg-workspace-switch"
                  title="Switch workspace"
                  aria-haspopup="dialog"
                  aria-expanded={picker === "workspace"}
                  onClick={openWorkspacePicker}
                >
                  <svg
                    className="fg-workspace-icon"
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    aria-hidden="true"
                  >
                    <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />
                  </svg>
                  <span>
                    {local.privacy
                      ? selectedWorkspaceId
                        ? "Workspace selected"
                        : "Choose workspace"
                      : workspaceLabel || "Choose workspace"}
                  </span>
                  <svg
                    viewBox="0 0 24 24"
                    width="16"
                    height="16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    aria-hidden="true"
                  >
                    <path d="m8 9 4-4 4 4m-8 6 4 4 4-4" />
                  </svg>
                  <span className="fg-sr-only">Switch workspace</span>
                </button>
              )}
              <button
                type="button"
                className="fg-utility-button"
                aria-label="Search commands"
                title="Search commands (Cmd/Ctrl+K)"
                aria-haspopup="dialog"
                onClick={() => setPicker("command")}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.7"
                  aria-hidden="true"
                >
                  <circle cx="10.5" cy="10.5" r="5.5" />
                  <path d="m15 15 5 5" />
                </svg>
                <span>Search</span>
              </button>
              {preferences && (
                <button
                  type="button"
                  className="fg-icon-button"
                  aria-label={`Use ${nextTheme} mode`}
                  title={`Use ${nextTheme} mode`}
                  disabled={!canChangeTheme}
                  onClick={() => preferences.setAppearance(nextTheme)}
                >
                  <svg
                    viewBox="0 0 24 24"
                    width="18"
                    height="18"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.7"
                    aria-hidden="true"
                  >
                    {nextTheme === "light" ? (
                      <>
                        <circle cx="12" cy="12" r="4" />
                        <path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2" />
                      </>
                    ) : (
                      <path d="M20 15a8 8 0 0 1-11-11 8.5 8.5 0 1 0 11 11Z" />
                    )}
                  </svg>
                </button>
              )}
            </div>
          </div>
        </header>

        <main
          id="main"
          ref={contentRef}
          tabIndex={-1}
          className="fg-page-content"
        >
          {children}
        </main>
      </div>

      <Modal
        open={mobileNavOpen}
        id="fg-mobile-navigation"
        className="fg-navigation-drawer"
        label="FinGenie navigation"
        onDismiss={() => setMobileNavOpen(false)}
      >
        <Sidebar
          {...sidebarProps}
          onNavigate={navigateFromDrawer}
          onDismiss={() => setMobileNavOpen(false)}
          onLogout={
            onLogout &&
            (() => {
              setMobileNavOpen(false);
              onLogout();
            })
          }
          onExitDemo={
            onExitDemo &&
            (() => {
              setMobileNavOpen(false);
              onExitDemo();
            })
          }
        />
      </Modal>
      <CommandPalette
        mode={picker}
        items={pickerItems}
        status={pickerStatus}
        onBrowseDocuments={() => choosePage("home")}
        onDismiss={() => setPicker(null)}
      />
    </div>
  );
}
