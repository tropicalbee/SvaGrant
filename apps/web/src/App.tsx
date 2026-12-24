import { MotionConfig } from "motion/react";

import { Footer, Header } from "@/components/chrome";
import { Faq } from "@/components/faq";
import { Features } from "@/components/features";
import { Hero } from "@/components/hero";
import { ProductPanel } from "@/components/product-panel";
import { Developers, Limits } from "@/components/sections";
import { Why } from "@/components/why";
import { DeveloperView } from "@/components/developer/developer-view";
import { WalletView } from "@/components/wallet/wallet-view";
import { useRoute } from "@/route";

export function App() {
  const route = useRoute();
  return (
    <MotionConfig reducedMotion="user">
      <div id="top" className="min-h-dvh bg-page">
        <Header route={route} />
        <main>
          {route === "wallet" && <WalletView />}
          {route === "developer" && <DeveloperView />}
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
