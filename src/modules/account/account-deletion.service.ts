import { getStripe } from "../../config/stripe.js";
import { supabaseAdmin } from "../../config/supabase.js";
import { AppError } from "../../middleware/error-handling.js";

const documentBucket = "candidate-documents";
const terminalSubscriptionStatuses = new Set(["canceled", "incomplete_expired"]);

function errorCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error
    ? String(error.code)
    : "UNKNOWN";
}

async function loadBillingIds(userId: string) {
  const [customerRows, subscriptionRows, checkoutRows, attemptRows] = await Promise.all([
    supabaseAdmin.from("billing_customers").select("stripe_customer_id").eq("user_id", userId),
    supabaseAdmin.from("subscriptions").select("stripe_subscription_id, stripe_customer_id").eq("user_id", userId),
    supabaseAdmin.from("billing_checkout_sessions").select("stripe_customer_id, stripe_subscription_id").eq("user_id", userId),
    supabaseAdmin.from("billing_checkout_attempts").select("stripe_customer_id").eq("user_id", userId),
  ]);

  const failed = [customerRows, subscriptionRows, checkoutRows, attemptRows].find((result) => result.error);
  if (failed?.error) throw failed.error;

  return {
    customerIds: [...new Set([
      ...(customerRows.data ?? []).map((row) => row.stripe_customer_id),
      ...(subscriptionRows.data ?? []).map((row) => row.stripe_customer_id),
      ...(checkoutRows.data ?? []).map((row) => row.stripe_customer_id),
      ...(attemptRows.data ?? []).map((row) => row.stripe_customer_id),
    ].filter((id): id is string => Boolean(id)))],
    subscriptionIds: [...new Set([
      ...(subscriptionRows.data ?? []).map((row) => row.stripe_subscription_id),
      ...(checkoutRows.data ?? []).map((row) => row.stripe_subscription_id),
    ].filter((id): id is string => Boolean(id)))],
  };
}

async function cancelStripeSubscriptions(customerIds: string[], localIds: string[]) {
  if (!customerIds.length && !localIds.length) return [];

  const stripe = getStripe();
  const subscriptions = new Map<string, string>();

  for (const customerId of customerIds) {
    try {
      for await (const subscription of stripe.subscriptions.list({ customer: customerId, status: "all", limit: 100 })) {
        subscriptions.set(subscription.id, subscription.status);
      }
    } catch (error) {
      if (errorCode(error) !== "resource_missing") throw error;
    }
  }

  for (const subscriptionId of localIds) {
    if (!subscriptions.has(subscriptionId)) {
      try {
        const subscription = await stripe.subscriptions.retrieve(subscriptionId);
        subscriptions.set(subscription.id, subscription.status);
      } catch (error) {
        if (errorCode(error) !== "resource_missing") throw error;
      }
    }
  }

  for (const [subscriptionId, status] of subscriptions) {
    if (!terminalSubscriptionStatuses.has(status)) {
      await stripe.subscriptions.cancel(subscriptionId);
    }
  }

  return [...subscriptions.keys()];
}

async function deleteStripeCustomers(customerIds: string[]) {
  for (const customerId of customerIds) {
    try {
      await getStripe().customers.del(customerId);
    } catch (error) {
      // The operation is retryable after partial progress; an already-removed
      // customer is therefore a successful cleanup result.
      if (errorCode(error) !== "resource_missing") throw error;
    }
  }
}

async function listUserStorageFiles(userId: string) {
  const files: string[] = [];
  const pendingFolders = [userId];

  while (pendingFolders.length > 0) {
    const folder = pendingFolders.pop()!;
    let offset = 0;

    while (true) {
      const { data, error } = await supabaseAdmin.storage
        .from(documentBucket)
        .list(folder, { limit: 100, offset });
      if (error) throw error;
      if (!data?.length) break;

      for (const entry of data) {
        const path = `${folder}/${entry.name}`;
        if (entry.id) files.push(path);
        else pendingFolders.push(path);
      }

      if (data.length < 100) break;
      offset += data.length;
    }
  }

  return files;
}

async function removeUserStorage(userId: string) {
  const paths = await listUserStorageFiles(userId);
  for (let index = 0; index < paths.length; index += 100) {
    const { error } = await supabaseAdmin.storage
      .from(documentBucket)
      .remove(paths.slice(index, index + 100));
    if (error) throw error;
  }
}

export async function deleteAccount(userId: string) {
  let stage = "loading billing data";
  try {
    const { customerIds, subscriptionIds } = await loadBillingIds(userId);

    stage = "canceling Stripe subscriptions";
    const canceledSubscriptionIds = await cancelStripeSubscriptions(customerIds, subscriptionIds);

    stage = "deleting Stripe customers";
    await deleteStripeCustomers(customerIds);

    stage = "deleting uploaded documents";
    await removeUserStorage(userId);

    stage = "removing account data";
    const { error: cleanupError } = await supabaseAdmin.rpc("delete_user_account_data", {
      p_user_id: userId,
      p_stripe_customer_ids: customerIds,
      p_stripe_subscription_ids: canceledSubscriptionIds,
    });
    if (cleanupError) throw cleanupError;

    stage = "deleting authentication account";
    const { error: authError } = await supabaseAdmin.auth.admin.deleteUser(userId);
    if (authError) throw authError;
  } catch (error) {
    console.error("Account deletion failed:", { stage, errorCode: errorCode(error) });
    const message = stage === "loading billing data"
      ? "We could not load billing details needed for deletion. Please try again."
      : stage === "canceling Stripe subscriptions"
        ? "We could not cancel all Stripe subscriptions. Please try again."
        : stage === "deleting Stripe customers"
          ? "We could not delete the Stripe customer. Please try again."
          : stage === "deleting uploaded documents"
            ? "We could not remove all uploaded documents. Please try again."
            : stage === "removing account data"
              ? "We could not remove all account data. Please try again."
              : "We could not delete the sign-in account. Please retry account deletion.";
    throw new AppError(
      stage === "loading billing data" || stage === "removing account data" || stage === "deleting authentication account" ? 500 : 502,
      "ACCOUNT_DELETION_FAILED",
      message,
    );
  }
}
