import { useId } from "react";

// The SvaGrant mark: an S split into two equal halves. The cut is a true hole.
export function LogoMark({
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
        <path d="M62 34L38 66" stroke="var(--mask-hide)" strokeWidth={7} />
      </mask>
      <path
        d="M82 22H40A14 14 0 0 0 40 50H60A14 14 0 0 1 60 78H18"
        fill="none"
        stroke="currentColor"
        strokeWidth={20}
        mask={`url(#${mask})`}
      />
    </svg>
  );
}
