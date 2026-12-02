import { test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";

test("DELETE /v1/me deletes the authenticated account and handles failures", async (t) => {
  const { supabaseAdmin, supabaseAuth } = await import("../src/config/supabase.ts");
  const { env } = await import("../src/config/env.ts");
  const { getStripe } = await import("../src/config/stripe.ts");
  const stripe = getStripe();
  const { accountRouter } = await import("../src/modules/account/account.routes.ts");
  const { errorHandler } = await import("../src/middleware/error-handling.ts");

  const originals = {
    from: supabaseAdmin.from,
    rpc: supabaseAdmin.rpc,
    storageFrom: supabaseAdmin.storage.from,
    getUser: supabaseAuth.auth.getUser,
    deleteUser: supabaseAdmin.auth.admin.deleteUser,
    subscriptionsList: stripe.subscriptions.list,
    subscriptionsRetrieve: stripe.subscriptions.retrieve,
    subscriptionsCancel: stripe.subscriptions.cancel,
    customersDelete: stripe.customers.del,
  };

  async function requestDelete(failCancel = false, token = "valid-token") {
    const calls: string[] = [];
    const admin = supabaseAdmin as any;
    const auth = supabaseAuth.auth as any;
    const stripeClient = stripe as any;

    auth.getUser = async (receivedToken: string) => receivedToken === "valid-token"
      ? { data: { user: { id: "synthetic-user", email: "person@example.invalid" } }, error: null }
      : { data: { user: null }, error: new Error("invalid token") };

    admin.from = (table: string) => {
      if (table === "user_entitlements") {
        throw new Error("Delete route must not require an active account");
      }
      const rows: Record<string, unknown[]> = {
        billing_customers: [{ stripe_customer_id: "cus_synthetic" }],
        subscriptions: [{ stripe_subscription_id: "sub_synthetic", stripe_customer_id: "cus_synthetic" }],
        billing_checkout_sessions: [],
        billing_checkout_attempts: [],
      };
      let query: any;
      query = {
        select: () => query,
        eq: () => query,
        then: (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
          Promise.resolve({ data: rows[table] ?? [], error: null }).then(resolve, reject),
      };
      return query;
    };

    stripeClient.subscriptions.list = () => ({
      async *[Symbol.asyncIterator]() {
        yield { id: "sub_synthetic", status: "active" };
      },
    });
    stripeClient.subscriptions.retrieve = async (id: string) => ({ id, status: "active" });
    stripeClient.subscriptions.cancel = async (id: string) => {
      calls.push(`cancel:${id}`);
      if (failCancel) throw Object.assign(new Error("synthetic Stripe failure"), { code: "api_error" });
      return { id, status: "canceled" };
    };
    stripeClient.customers.del = async (id: string) => {
      calls.push(`customer:${id}`);
      return { id, deleted: true };
    };

    admin.storage.from = (bucket: string) => {
      assert.equal(bucket, "candidate-documents");
      return {
        list: async (folder: string) => {
          if (folder === "synthetic-user") return { data: [{ name: "document-a", id: null }], error: null };
          if (folder === "synthetic-user/document-a") return { data: [{ name: "cv.pdf", id: "object-a" }], error: null };
          return { data: [], error: null };
        },
        remove: async (paths: string[]) => {
          calls.push(`storage:${paths.join(",")}`);
          return { data: paths, error: null };
        },
      };
    };
    admin.rpc = async (name: string, args: Record<string, unknown>) => {
      calls.push("database");
      assert.equal(name, "delete_user_account_data");
      assert.deepEqual(args, {
        p_user_id: "synthetic-user",
        p_stripe_customer_ids: ["cus_synthetic"],
        p_stripe_subscription_ids: ["sub_synthetic"],
      });
      return { error: null };
    };
    admin.auth.admin.deleteUser = async (id: string) => {
      calls.push(`auth:${id}`);
      return { data: { user: null }, error: null };
    };

    const app = express();
    app.use("/v1", accountRouter);
    app.use(errorHandler);
    const server = app.listen(0);
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    try {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/me`, {
        method: "DELETE",
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return { response, calls };
    } finally {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }

  t.after(() => {
    const admin = supabaseAdmin as any;
    const auth = supabaseAuth.auth as any;
    const stripeClient = stripe as any;
    admin.from = originals.from;
    admin.rpc = originals.rpc;
    admin.storage.from = originals.storageFrom;
    auth.getUser = originals.getUser;
    admin.auth.admin.deleteUser = originals.deleteUser;
    stripeClient.subscriptions.list = originals.subscriptionsList;
    stripeClient.subscriptions.retrieve = originals.subscriptionsRetrieve;
    stripeClient.subscriptions.cancel = originals.subscriptionsCancel;
    stripeClient.customers.del = originals.customersDelete;
  });

  await t.test("is disabled by default and performs no deletion", async () => {
    assert.equal(env.ACCOUNT_DELETION_ENABLED, false);
    const { response, calls } = await requestDelete();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, "ACCOUNT_DELETION_UNAVAILABLE");
    assert.deepEqual(calls, []);
  });

  env.ACCOUNT_DELETION_ENABLED = true;
  t.after(() => { env.ACCOUNT_DELETION_ENABLED = false; });

  await t.test("cancels billing, removes storage and database data, then deletes auth user", async () => {
    const { response, calls } = await requestDelete();
    assert.equal(response.status, 204);
    assert.deepEqual(calls, [
      "cancel:sub_synthetic",
      "customer:cus_synthetic",
      "storage:synthetic-user/document-a/cv.pdf",
      "database",
      "auth:synthetic-user",
    ]);
  });

  await t.test("returns a clear error and stops before deleting data when Stripe cancellation fails", async () => {
    const originalError = console.error;
    console.error = () => undefined;
    try {
      const { response, calls } = await requestDelete(true);
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), {
        error: {
          code: "ACCOUNT_DELETION_FAILED",
          message: "We could not cancel all Stripe subscriptions. Please try again.",
          details: null,
        },
      });
      assert.deepEqual(calls, ["cancel:sub_synthetic"]);
    } finally {
      console.error = originalError;
    }
  });

  await t.test("requires an authenticated user", async () => {
    const { response, calls } = await requestDelete(false, "");
    assert.equal(response.status, 401);
    assert.deepEqual(calls, []);
  });
});
