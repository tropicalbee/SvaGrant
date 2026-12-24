// The agent's face: a dashed head (not a person), a solid face panel and
// closed eyes (it sees nothing). Sharp at 20, 24, 32 and 40px.
export function AgentMark({
  size = 24,
  className,
  ...props
}: React.SVGProps<SVGSVGElement> & { size?: number }) {
  // Drawn in real pixels so the stroke is never scaled; small marks get
  // fewer, longer dashes.
  const at = (n: number) => (n * size) / 32;
  const dashes = size <= 24 ? 8 : size <= 32 ? 10 : 12;
  const radius = size / 2 - 1;
  const period = (2 * Math.PI * radius) / dashes;
  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      fill="none"
      stroke="currentColor"
      strokeWidth={size <= 24 ? 1.25 : 1.5}
      strokeLinecap="round"
      aria-hidden="true"
      className={className}
      {...props}
    >
      <circle
        cx={size / 2}
        cy={size / 2}
        r={radius}
        strokeDasharray={`${period * 0.65} ${period * 0.35}`}
      />
      <rect x={at(7)} y={at(10)} width={at(18)} height={at(12)} rx={at(4.5)} />
      <path
        d={`M${at(10.5)} ${at(15)}q${at(2)} ${at(2.5)} ${at(4)} 0M${at(17.5)} ${at(15)}q${at(2)} ${at(2.5)} ${at(4)} 0`}
      />
    </svg>
  );
}
