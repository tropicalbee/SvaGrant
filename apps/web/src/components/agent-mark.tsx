import { useId } from "react";

// The agent's face: a dashed head (not a person) around a happy face panel
// with closed eyes (it sees nothing). The eyes are true holes.
export function AgentMark({
  size = 24,
  className,
  ...props
}: React.SVGProps<SVGSVGElement> & { size?: number }) {
  const mask = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <mask
        id={mask}
        maskUnits="userSpaceOnUse"
        x={0}
        y={0}
        width={100}
        height={100}
      >
        <rect width={100} height={100} fill="var(--mask-show)" />
        <path
          d="M31 53q6.5 -10 13 0M56 53q6.5 -10 13 0"
          fill="none"
          stroke="var(--mask-hide)"
          strokeWidth={6}
          strokeLinecap="round"
        />
      </mask>
      <circle
        cx={50}
        cy={50}
        r={43}
        fill="none"
        stroke="currentColor"
        strokeWidth={8}
        strokeDasharray="27.4 17.63"
      />
      <rect
        x={19}
        y={29}
        width={62}
        height={42}
        rx={19}
        fill="currentColor"
        mask={`url(#${mask})`}
      />
    </svg>
  );
}
