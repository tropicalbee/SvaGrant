import { useId } from "react";
import { ShieldCheck } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";

import clerkFace from "@/assets/clerk-face.webp";
import meeraFace from "@/assets/meera-face.webp";
import { AgentMark } from "@/components/agent-mark";
import { cn } from "@/lib/utils";
import type { Link, Place } from "@/story";

const NODE_W = 124;
const NODE_H = 96;

// A square: her details can be seen to cross the bottom, away from the agent.
const nodes: Record<
  Place,
  { x: number; y: number; name: string; detail: string }
> = {
  agent: { x: 4, y: 24, name: "AI agent", detail: "demo-agent" },
  gateway: { x: 212, y: 24, name: "SvaGrant", detail: "policy 1.0.0" },
  meera: { x: 4, y: 300, name: "Meera", detail: "her wallet" },
  hospital: { x: 212, y: 300, name: "Hospital", detail: "verifier" },
};

type Line = {
  ends: [Place, Place];
  from: [number, number];
  to: [number, number];
  rest: string; // the label while the line is not in use
  label: [number, number, "start" | "middle" | "end"];
};

const lines: Line[] = [
  {
    ends: ["meera", "agent"],
    from: [66, 296],
    to: [66, 124],
    rest: "asks",
    label: [76, 214, "start"],
  },
  {
    ends: ["agent", "gateway"],
    from: [132, 72],
    to: [208, 72],
    rest: "requests",
    label: [170, 60, "middle"],
  },
  {
    ends: ["gateway", "meera"],
    from: [218, 124],
    to: [122, 296],
    rest: "approval",
    label: [170, 214, "middle"],
  },
  {
    ends: ["meera", "hospital"],
    from: [132, 348],
    to: [208, 348],
    rest: "2 details",
    label: [170, 336, "middle"],
  },
  {
    ends: ["hospital", "gateway"],
    from: [274, 296],
    to: [274, 124],
    rest: "receipt",
    label: [264, 214, "end"],
  },
];

function Picture({ place, cx, cy }: { place: Place; cx: number; cy: number }) {
  const clip = useId();
  const face =
    place === "meera" ? meeraFace : place === "hospital" ? clerkFace : null;
  return (
    <>
      <circle cx={cx} cy={cy} r={20} className="fill-muted stroke-border" />
      {face ? (
        <>
          <clipPath id={clip}>
            <circle cx={cx} cy={cy} r={19.5} />
          </clipPath>
          <image
            href={face}
            x={cx - 20}
            y={cy - 20}
            width={40}
            height={40}
            clipPath={`url(#${clip})`}
          />
        </>
      ) : place === "agent" ? (
        <AgentMark x={cx - 12} y={cy - 12} size={24} />
      ) : (
        <ShieldCheck x={cx - 10} y={cy - 10} size={20} strokeWidth={1.5} />
      )}
    </>
  );
}

export function FlowMap({ link, run }: { link: Link | null; run: number }) {
  const reduce = useReducedMotion();

  return (
    <svg
      viewBox="0 0 340 420"
      role="img"
      aria-label="Meera asks the agent. The agent sends requests to SvaGrant. SvaGrant asks Meera to approve. Her details go straight from her wallet to the hospital. The hospital sends a receipt to SvaGrant."
      className="mx-auto block w-full max-w-[380px]"
    >
      {lines.map((line) => {
        const [a, b] = line.ends;
        const forward = link?.from === a && link.to === b;
        const active = forward || (link?.from === b && link.to === a);
        const [x1, y1] = active && !forward ? line.to : line.from;
        const [x2, y2] = active && !forward ? line.from : line.to;
        const angle = (Math.atan2(y2 - y1, x2 - x1) * 180) / Math.PI;
        const [lx, ly, anchor] = line.label;
        const drawKey = active ? `${run}-${a}-${link!.to}-${link!.label}` : "";
        return (
          <g key={`${a}-${b}`} fill="none" strokeLinecap="round">
            <path
              d={`M${line.from.join()} L${line.to.join()}`}
              className="stroke-border"
              strokeWidth={1.5}
            />
            {active && (
              <g key={drawKey} className="stroke-foreground" strokeWidth={2}>
                <motion.path
                  d={`M${x1},${y1} L${x2},${y2}`}
                  initial={reduce ? false : { pathLength: 0 }}
                  animate={{ pathLength: 1 }}
                  transition={{ duration: 0.9, ease: "easeInOut" }}
                />
                <g transform={`translate(${x2} ${y2}) rotate(${angle})`}>
                  <motion.path
                    d="M-8,-5 L0,0 L-8,5"
                    strokeLinejoin="round"
                    initial={reduce ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: 0.2, delay: reduce ? 0 : 0.8 }}
                  />
                </g>
              </g>
            )}
            {/* The page-coloured outline keeps the label clear of the line. */}
            <text
              x={lx}
              y={ly}
              textAnchor={anchor}
              strokeWidth={8}
              strokeLinejoin="round"
              className={cn(
                "stroke-page text-[13px] [paint-order:stroke]",
                active
                  ? "fill-foreground font-medium"
                  : "fill-muted-foreground",
              )}
            >
              {active ? link!.label : line.rest}
            </text>
          </g>
        );
      })}

      {(Object.keys(nodes) as Place[]).map((place) => {
        const { x, y, name, detail } = nodes[place];
        const cx = x + NODE_W / 2;
        const active = link?.from === place || link?.to === place;
        return (
          <g key={place}>
            <rect
              x={x}
              y={y}
              width={NODE_W}
              height={NODE_H}
              rx={10}
              strokeWidth={active ? 1.5 : 1}
              className={cn(
                "fill-card transition-colors duration-[250ms]",
                active ? "stroke-foreground" : "stroke-border",
              )}
            />
            <Picture place={place} cx={cx} cy={y + 30} />
            <text
              x={cx}
              y={y + 68}
              textAnchor="middle"
              className="fill-foreground text-[14px] font-medium"
            >
              {name}
            </text>
            <text
              x={cx}
              y={y + 85}
              textAnchor="middle"
              className="fill-muted-foreground text-[13px]"
            >
              {detail}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
