import { AppShell } from './components/AppShell';
import { AuthGate } from './components/AuthGate';
import { lazyChunk } from './lib/lazyChunk';
import {
  matchFleetMetricRoute,
  matchNodeRoute,
  ROUTES,
  RouterProvider,
  useLocation,
} from './lib/router';
import { ThemeProvider } from './lib/theme';
import { ClusterProvider, useClusterData } from './lib/useClusterData';
import { OverviewPage } from './pages/OverviewPage';

const ActivityPage = lazyChunk(() => import('./pages/ActivityPage').then((m) => m.ActivityPage));
const ComparePage = lazyChunk(() => import('./pages/ComparePage').then((m) => m.ComparePage));
const EfficiencyPage = lazyChunk(() => import('./pages/EfficiencyPage').then((m) => m.EfficiencyPage));
const EnergyPage = lazyChunk(() => import('./pages/EnergyPage').then((m) => m.EnergyPage));
const EnginesPage = lazyChunk(() => import('./pages/EnginesPage').then((m) => m.EnginesPage));
const FleetManagePage = lazyChunk(() => import('./pages/FleetManagePage').then((m) => m.FleetManagePage));
const FleetMetricPage = lazyChunk(() => import('./pages/FleetMetricPage').then((m) => m.FleetMetricPage));
const KioskPage = lazyChunk(() => import('./pages/KioskPage').then((m) => m.KioskPage));
const MissionsPage = lazyChunk(() => import('./pages/MissionsPage').then((m) => m.MissionsPage));
const NodeDetailPage = lazyChunk(() => import('./pages/NodeDetailPage').then((m) => m.NodeDetailPage));
const TokensPage = lazyChunk(() => import('./pages/TokensPage').then((m) => m.TokensPage));
const TopologyPage = lazyChunk(() => import('./pages/TopologyPage').then((m) => m.TopologyPage));

function PageSwitch() {
  const pathname = useLocation();
  const nodeId = matchNodeRoute(pathname);

  if (nodeId) {
    return <NodeDetailPage key={nodeId} nodeId={nodeId} />;
  }

  if (pathname === ROUTES.fleetManage || pathname === ROUTES.nodes) {
    return <FleetManagePage />;
  }

  const fleetMatch = matchFleetMetricRoute(pathname);
  if (fleetMatch) {
    return (
      <FleetMetricPage
        metric={fleetMatch.metric}
        redirectCanonical={!fleetMatch.valid}
      />
    );
  }

  switch (pathname) {
    case ROUTES.engines:
      return <EnginesPage />;
    case ROUTES.tokens:
      return <TokensPage />;
    case ROUTES.efficiency:
      return <EfficiencyPage />;
    case ROUTES.energy:
      return <EnergyPage />;
    case ROUTES.compare:
      return <ComparePage />;
    case ROUTES.missions:
      return <MissionsPage />;
    case ROUTES.topology:
      return <TopologyPage />;
    case ROUTES.activity:
      return <ActivityPage />;
    case ROUTES.kiosk:
      return <KioskPage />;
    default:
      return <OverviewPage />;
  }
}

function AuthenticatedApp() {
  const { authLoading, authRequired } = useClusterData();

  if (authLoading) {
    return (
      <div
        className="flex min-h-screen items-center justify-center"
        style={{ backgroundColor: 'var(--bg-base)' }}
      >
        <div
          className="h-6 w-6 animate-spin rounded-full border-2 border-t-transparent"
          style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }}
          aria-label="Checking session"
        />
      </div>
    );
  }

  if (authRequired) {
    return <AuthGate />;
  }

  return (
    <AppShell>
      <PageSwitch />
    </AppShell>
  );
}

export function App() {
  return (
    <ThemeProvider>
      <RouterProvider>
        <ClusterProvider>
          <AuthenticatedApp />
        </ClusterProvider>
      </RouterProvider>
    </ThemeProvider>
  );
}

export default App;
