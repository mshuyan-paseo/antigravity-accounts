/**
 * Browser fixture entry (dispatch 82-A): registers the REAL plugin through
 * contribute() with a recording client, then mounts the registered components
 * inside faithful Paseo 0.22.1 host shells. The test seeds snapshot fixtures
 * through window.fixture BEFORE calling window.fixture.mount().
 *
 * Page modes (?page=):
 *  - settings: mobile (Platform.OS=ios) addSettingsScreen entry inside PageLayout
 *  - screen:   desktop addScreen route inside a bounded full-viewport shell
 *  - footer:   PC sidebar footer row; a real click opens the screen route
 */
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import contribute from '../../index.client';
import { controls, PageLayout, BoundedScreen, SidebarFooterHost, Platform, theme, host } from 'browser-test-host';

const record = (api) => (def) => { controls.registrations.push({ api, def }); return () => {}; };
const client = {
  addScreen: record('addScreen'),
  addSidebarHeaderItem: record('addSidebarHeaderItem'),
  addSidebarFooterItem: record('addSidebarFooterItem'),
  addSettingsScreen: record('addSettingsScreen'),
  addCommandCenterItem: record('addCommandCenterItem'),
};

const pageMode = new URLSearchParams(location.search).get('page') ?? 'settings';
Platform.OS = pageMode === 'settings' ? 'ios' : 'web';
const mobileLayout = { compact: true, platform: 'ios' };
const desktopLayout = { compact: false, platform: 'web' };
const screenProps = { theme, host, layout: pageMode === 'settings' ? mobileLayout : desktopLayout, navigation: { openAgent() {} } };

window.stopContributing = contribute(client);

function SettingsApp() {
  const settings = controls.registrations.find((r) => r.api === 'addSettingsScreen');
  if (!settings) return <div data-testid="missing-settings-registration">no addSettingsScreen registration</div>;
  const Component = settings.def.Component;
  return <PageLayout><Component {...screenProps} /></PageLayout>;
}

function ScreenApp() {
  const screen = controls.registrations.find((r) => r.api === 'addScreen');
  const Component = screen.def.Component;
  return <BoundedScreen><Component {...screenProps} /></BoundedScreen>;
}

function FooterApp() {
  const [opened, setOpened] = useState(null);
  const footer = controls.registrations.find((r) => r.api === 'addSidebarFooterItem');
  const screen = controls.registrations.find((r) => r.api === 'addScreen');
  const FooterComponent = footer.def.Component;
  const ScreenComponent = screen.def.Component;
  return (
    <div style={{ display: 'flex', flexDirection: 'row', height: '100vh' }}>
      <SidebarFooterHost>
        <FooterComponent
          theme={theme} host={host} layout={desktopLayout}
          currentScreen={opened ? { screenId: 'accounts' } : null}
          openScreen={(input) => { controls.openedScreens.push(input); setOpened(input); }}
          openPopover={() => {}}
        />
      </SidebarFooterHost>
      {opened && (
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <BoundedScreen><ScreenComponent {...screenProps} layout={desktopLayout} /></BoundedScreen>
        </div>
      )}
    </div>
  );
}

window.fixture.mount = () => {
  const App = pageMode === 'settings' ? SettingsApp : pageMode === 'screen' ? ScreenApp : FooterApp;
  createRoot(document.getElementById('root')).render(<App />);
};
window.fixture.registrationSummary = () => controls.registrations.map((r) => ({
  api: r.api, id: r.def.id, title: r.def.title, icon: r.def.icon, componentName: r.def.Component?.name ?? null,
}));