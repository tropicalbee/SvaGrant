import { lazy, Suspense, type ComponentType } from "react";
import { MotionConfig } from "motion/react";

import { Footer, Header } from "@/components/chrome";
import { Faq } from "@/components/faq";
import { Features } from "@/components/features";
import { Hero } from "@/components/hero";
import { ProductPanel } from "@/components/product-panel";
import { Developers, Limits } from "@/components/sections";
import { Why } from "@/components/why";
import { useRoute } from "@/route";

function NotLoaded() {
  return (
    <div className="wrap min-h-dvh py-8">
      <h1 tabIndex={-1} className="text-2xl font-medium outline-none">
        This screen did not load
      </h1>
      <p className="mt-2">Check your connection, then reload the page.</p>
    </div>
  );
}

const screen = (load: () => Promise<ComponentType>) =>
  lazy(() =>
    load().then<{ default: ComponentType }, { default: ComponentType }>(
      (view) => ({ default: view }),
      () => ({ default: NotLoaded }),
    ),
  );

const WalletView = screen(() =>
  import("@/components/wallet/wallet-view").then((m) => m.WalletView),
);
const DeveloperView = screen(() =>
  import("@/components/developer/developer-view").then((m) => m.DeveloperView),
);

export function App() {
  const route = useRoute();
  return (
    <MotionConfig reducedMotion="user">
      <div id="top" className="min-h-dvh bg-page">
        <Header route={route} />
        <main>
          {/* Keyed: no screen waits behind the one before it. */}
          <Suspense
            key={route}
            fallback={
              <p className="wrap min-h-dvh py-8 text-muted-foreground">
                Loading
              </p>
            }
          >
            {route === "wallet" && <WalletView />}
            {route === "developer" && <DeveloperView />}
          </Suspense>
          {route === "home" && (
            <>
              <Hero />
              <Why />
              <ProductPanel />
              <Limits />
              <Features />
              <Developers />
              <Faq />
            </>
          )}
        </main>
        <Footer />
      </div>
    </MotionConfig>
  );
}
