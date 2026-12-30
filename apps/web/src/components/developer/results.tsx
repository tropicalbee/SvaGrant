import { HELD_OUT, RESULTS, RESULTS_DATE } from "@/trace-data";

const cell = "border-t py-2.5 pl-3 text-right align-top tabular-nums";

export function Results() {
  return (
    <section aria-labelledby="results-title" className="mt-12 max-w-3xl">
      <h2 id="results-title" className="text-head font-medium">
        Measured results
      </h2>
      <p className="mt-2 text-frame text-muted-foreground">
        Run on {RESULTS_DATE}. One laptop, scripted model, synthetic data.
      </p>
      <table className="mt-4 w-full text-frame">
        <thead>
          <tr>
            <th scope="col" className="pb-2 text-left font-medium">
              Measure
            </th>
            <th scope="col" className="pb-2 pl-3 text-right font-medium">
              Ordinary agent
            </th>
            <th scope="col" className="pb-2 pl-3 text-right font-medium">
              SvaGrant
            </th>
          </tr>
        </thead>
        <tbody>
          {RESULTS.map(([measure, ordinary, svagrant]) => (
            <tr key={measure}>
              <th
                scope="row"
                className="border-t py-2.5 text-left align-top font-normal"
              >
                {measure}
              </th>
              <td className={cell}>{ordinary}</td>
              <td className={`${cell} font-semibold`}>{svagrant}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-3 text-frame font-medium">{HELD_OUT}.</p>
      <p className="mt-2 text-frame text-muted-foreground">
        The ordinary agent is one common design, not every agent: it holds a
        broad token and sees the whole identity record. SvaGrant's time includes
        no model time or network. Source: evaluation/REPORT.md.
      </p>
    </section>
  );
}
