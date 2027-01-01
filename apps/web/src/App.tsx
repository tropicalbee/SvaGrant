import { lazy, Suspense, useEffect, type ComponentType } from "react";
import { MotionConfig } from "motion/react";

import { Frame, type Screen } from "@/components/app/frame";
import meera from "@/assets/meera-face.webp";
import { usePerson, useStaff } from "@/api/person";
import { Actions } from "@/components/app/actions";
import { LoadingPage } from "@/components/app/loading";
import { column, Page, Panel, PanelBody } from "@/components/app/page";
import { Footer } from "@/components/app/brand";
import { Header } from "@/components/chrome";
import { Faq } from "@/components/faq";
import { Features } from "@/components/features";
import { Hero } from "@/components/hero";
import { How } from "@/components/how";
import { Developers, Limits } from "@/components/sections";
import { Why } from "@/components/why";
import { useRoute, type Route } from "@/route";
import { scripted } from "@/scripted/on";
import { useTitle } from "@/screens/use";

function NotLoaded() {
  return (
    <div className={column}>
      <h1 tabIndex={-1} className="text-title font-semibold">
        This screen did not load
      </h1>
      <p className="mt-2">
        Check your internet connection, then reload the page.
      </p>
    </div>
  );
}

const screen = <P extends object>(load: () => Promise<ComponentType<P>>) =>
  lazy(() =>
    load().then<{ default: ComponentType<P> }, { default: ComponentType<P> }>(
      (view) => ({ default: view }),
      () => ({ default: NotLoaded }),
    ),
  );

const Start = screen(() => import("@/screens/start").then((m) => m.default));
const Visits = screen(() => import("@/screens/visits").then((m) => m.default));
const Join = screen(() => import("@/screens/join").then((m) => m.default));
const Desk = screen(() => import("@/screens/desk").then((m) => m.default));
const Stopped = screen(() =>
  import("@/screens/stopped").then((m) => m.default),
);
const Missing = screen(() =>
  import("@/screens/missing").then((m) => m.default),
);
const Wallet = screen(() => import("@/screens/wallet").then((m) => m.default));
const Developer = screen(() =>
  import("@/developer/page").then((m) => m.DeveloperPage),
);

// Which link of the frame is the current one.
const current: Partial<Record<Route["page"], Screen>> = {
  visits: "visits",
  stopped: "visits",
  wallet: "wallet",
  desk: "desk",
  developer: "developer",
};

// What the scripted demo has no answers for.
function needsServers(route: Route) {
  if (route.page === "visits")
    return ["add", "ticket", "stop-link"].includes(route.part ?? "");
  if (route.page === "wallet") return route.part === "switch";
  return ["join", "desk", "developer", "stopped"].includes(route.page);
}

function NeedsServers() {
  const title = "This part needs the real services";
  useTitle(title);
  return (
    <Page
      title={title}
      lead="This page is a scripted demo. It has no servers behind it."
    >
      <Panel>
        <PanelBody className="flex flex-col gap-4">
          <p>
            On your own computer you can run the whole app, with the hospital
            desk, Tara’s pass and the developer view.
          </p>
          <Actions
            no={{ label: "Go back", href: "#/visits" }}
            yes={{
              label: "Read the setup guide",
              href: "https://github.com/tropicalbee/SvaGrant/blob/main/SETUP.md",
            }}
          />
        </PanelBody>
      </Panel>
    </Page>
  );
}

function Landing() {
  // The next screens load behind this page, so that "Try it as Meera" does not
  // wait. A failure shows when the screen itself is opened.
  useEffect(() => {
    void import("@/screens/start").catch(() => {});
    void import("@/screens/visits").catch(() => {});
  }, []);
  return (
    <div id="top" className="min-h-dvh bg-page">
      <Header />
      <main>
        <Hero />
        <Why />
        <How />
        <Limits />
        <Features />
        <Developers />
        <Faq />
      </main>
      <Footer />
    </div>
  );
}

export function App() {
  const route = useRoute();
  const person = usePerson();
  const staff = useStaff();
  const unavailable = scripted && needsServers(route);
  return (
    <MotionConfig reducedMotion="user">
      {route.page === "home" ? (
        <Landing />
      ) : (
        <Frame
          current={current[route.page]}
          person={
            route.page === "desk"
              ? staff?.name
                ? { name: staff.name }
                : undefined
              : person
                ? {
                    name: person.name,
                    face: person.name === "Meera" ? meera : undefined,
                  }
                : undefined
          }
          onSignOut={route.page === "desk" ? staff?.signOut : person?.signOut}
          signOutLabel={route.page === "desk" ? staff?.label : undefined}
        >
          {/* Keyed: no screen waits behind the one before it. */}
          <Suspense
            // Another person gets a new screen: nothing of the last one stays.
            // Not on the invitation, where the invited person signs in halfway.
            key={
              // The desk has its own sign-in: a practice copy made on the way
              // must not restart it.
              ["join", "desk", "developer"].includes(route.page)
                ? route.page
                : `${route.page}-${person?.name ?? ""}`
            }
            fallback={
              <LoadingPage
                title="One moment"
                what="Loading this page."
                rows={3}
                wide={route.page === "visits" && !route.id}
              />
            }
          >
            {unavailable ? (
              <NeedsServers />
            ) : (
              <>
                {route.page === "start" && <Start />}
                {route.page === "visits" && <Visits route={route} />}
                {route.page === "join" && <Join />}
                {route.page === "stopped" && <Stopped kind={route.id} />}
                {route.page === "wallet" && <Wallet route={route} />}
                {route.page === "desk" && <Desk route={route} />}
                {route.page === "developer" && <Developer id={route.id} />}
                {route.page === "missing" && <Missing />}
              </>
            )}
          </Suspense>
        </Frame>
      )}
    </MotionConfig>
  );
}
