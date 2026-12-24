import meera from "@/assets/meera.webp";
import { AgentMark } from "@/components/agent-mark";
import { Button } from "@/components/ui/button";
import { DotPattern } from "@/components/ui/dot-pattern";

export function Hero() {
  return (
    <section className="border-b">
      <div className="wrap grid lg:min-h-[420px] lg:grid-cols-[minmax(0,1fr)_minmax(0,400px)] lg:gap-12">
        <div className="flex flex-col justify-center py-12 lg:py-8">
          <h1 className="text-[32px] leading-[1.08] font-medium tracking-[-0.04em] text-balance min-[360px]:text-[36px] lg:text-[48px]">
            Agents act. <br className="hidden sm:block" />
            You keep your identity.
          </h1>
          <p className="mt-4 max-w-md text-base text-muted-foreground">
            SvaGrant lets an AI agent book a hospital visit for you without ever
            seeing your identity details.
          </p>
          <div className="mt-6 flex flex-wrap items-center gap-5">
            <Button asChild size="lg" className="h-11">
              <a href="#demo">Try the demo</a>
            </Button>
            <a
              href="#developers"
              className="inline-flex min-h-11 items-center text-base underline hover:text-muted-foreground"
            >
              For developers
            </a>
          </div>
        </div>

        {/* No bottom padding: the drawing is cropped on the section border. */}
        <div className="relative flex items-end justify-end sm:justify-center lg:justify-end">
          <DotPattern
            width={16}
            height={16}
            cr={0.8}
            className="text-foreground/10"
          />
          <div className="relative aspect-[1000/1218] h-[300px] lg:h-[380px]">
            <img
              src={meera}
              alt="Meera, an older woman in glasses and a sari, reading her phone at a table."
              width={1000}
              height={1218}
              className="size-full"
            />
            {/* Hides where the table is cut at the drawing's left edge. Its
                height keeps it below her hands. */}
            <div className="absolute bottom-0 left-[-42px] flex h-[84px] w-[248px] flex-col justify-center rounded-t-lg border border-b-0 bg-card px-3 text-[13px] leading-5 lg:left-[-96px] lg:h-[108px] lg:text-sm">
              <p className="flex items-center gap-2 font-medium">
                <AgentMark size={20} />
                demo-agent
              </p>
              <p>Wants to book one hospital visit</p>
              <p className="text-muted-foreground">Waiting for Meera</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
