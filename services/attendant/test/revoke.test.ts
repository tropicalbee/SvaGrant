import { randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { makeHarness } from "./support.js";

type Harness = Awaited<ReturnType<typeof makeHarness>>;

async function linked(h: Harness) {
  const receipt = await h.seedReceipt();
  await h.memory.repository.linkAppointment(receipt.workflowId, randomUUID());
  return receipt;
}
async function issued(h: Harness) {
  const receipt = await linked(h);
  const { jwt } = await h.authorization(receipt);
  const response = await h.execute(jwt);
  const { pass_code: passCode } = response.json<{ pass_code: string }>();
  return { receipt, passCode };
}
const revoke = (h: Harness, workflowId: string, headers: object = h.bearer) =>
  h.app.inject({
    method: "POST",
    url: "/appointments/revoke",
    headers: headers as Record<string, string>,
    payload: { workflow_id: workflowId },
  });
const valid = async (h: Harness, passCode: string) =>
  (
    await h.app.inject({
      method: "POST",
      url: "/passes/check",
      headers: { authorization: `Bearer ${h.checkToken}` },
      payload: { pass_code: passCode },
    })
  ).json<{ valid: boolean }>().valid;

test("AUTH a revoked workflow's pass checks as not valid, others stay good", async () => {
  const h = await makeHarness();
  const mine = await issued(h);
  const other = await issued(h);
  expect(await valid(h, mine.passCode)).toBe(true);
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await revoke(h, mine.receipt.workflowId);
    expect(answer.statusCode).toBe(200);
    expect(answer.json()).toEqual({ revoked: true });
    expect(answer.headers["cache-control"]).toBe("no-store");
  }
  expect(await valid(h, mine.passCode)).toBe(false);
  expect(await valid(h, other.passCode)).toBe(true);
});

test("AUTH only the gateway revokes, not the desk's check token", async () => {
  const h = await makeHarness();
  const mine = await issued(h);
  for (const headers of [{}, { authorization: `Bearer ${h.checkToken}` }])
    expect((await revoke(h, mine.receipt.workflowId, headers)).statusCode).toBe(
      401,
    );
  expect(await valid(h, mine.passCode)).toBe(true);
});

test("AUTH no pass is issued after a revoke, also one already on its way or linked late", async () => {
  const h = await makeHarness();
  const onTheWay = await linked(h);
  const { jwt } = await h.authorization(onTheWay);
  // The pass booking has read the link and not yet stored the pass.
  const [response] = await Promise.all([
    h.execute(jwt),
    h.memory.repository.revoke(onTheWay.workflowId),
  ]);
  expect(response.json()).toEqual({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
  expect(h.memory.passes.size).toBe(0);

  const never = await h.seedReceipt();
  expect((await revoke(h, never.workflowId)).json()).toEqual({ revoked: true });
  await h.memory.repository.linkAppointment(never.workflowId, randomUUID());
  const late = await h.authorization(never);
  expect((await h.execute(late.jwt)).json()).toEqual({
    status: "FAILED",
    code: "APPOINTMENT_NOT_LINKED",
  });
  expect(h.memory.passes.size).toBe(0);
});
