"use client";

import { useCallback, useEffect, useState } from "react";
import { transitionTriageItem } from "@/lib/triage/state-machine";
import type { TriageItemState } from "@/lib/triage/types";
import type { TriageCardMutation } from "../cards/TriageCard";

interface QueueResponse {
  data?: { items?: TriageItemState[] };
  error?: string;
}

interface UpdateResponse {
  data?: { item?: TriageItemState };
  current?: TriageItemState;
  error?: string;
}

export interface TriageConflict {
  current: TriageItemState;
  mutation: TriageCardMutation;
}

export function useTriageBoard() {
  const [items, setItems] = useState<TriageItemState[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<TriageConflict | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/triage/queue?orgId=default", {
      cache: "no-store",
      signal: controller.signal,
      headers: { Accept: "application/json" },
    })
      .then(async (response) => {
        const body = await response.json() as QueueResponse;
        if (!response.ok || !Array.isArray(body.data?.items)) {
          throw new Error(body.error ?? `Unable to load triage items (${response.status}).`);
        }
        setItems(body.data.items);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) {
          setError(reason instanceof Error ? reason.message : "Unable to load triage items.");
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setIsLoading(false);
      });
    return () => controller.abort();
  }, []);

  const updateItem = useCallback(async (item: TriageItemState, mutation: TriageCardMutation) => {
    const optimistic = transitionTriageItem(item, { ...mutation, actor: "triage-board" });
    if (!optimistic.ok) {
      setError(optimistic.message);
      return;
    }

    if (optimistic.changed) {
      setItems((current) => current.map((candidate) =>
        candidate.id === item.id ? optimistic.item : candidate));
    }
    setError(null);
    try {
      const response = await fetch("/api/triage/queue", {
        method: "PATCH",
        headers: { "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          id: item.id,
          expectedVersion: item.version,
          orgId: item.orgId,
          ...mutation,
        }),
      });
      const body = await response.json() as UpdateResponse;
      const currentItem = body.current;
      if (response.status === 409 && currentItem) {
        setItems((current) => current.map((candidate) =>
          candidate.id === item.id ? currentItem : candidate));
        setConflict({ current: currentItem, mutation });
        return;
      }
      const updatedItem = body.data?.item;
      if (!response.ok || !updatedItem) {
        throw new Error(body.error ?? `Unable to update triage item (${response.status}).`);
      }
      setItems((current) => current.map((candidate) =>
        candidate.id === item.id ? updatedItem : candidate));
      setConflict(null);
    } catch (reason) {
      setItems((current) => current.map((candidate) =>
        candidate.id === item.id ? item : candidate));
      setError(reason instanceof Error ? reason.message : "Unable to update triage item.");
    }
  }, []);

  const resolveConflict = useCallback(async (action: "merge" | "dismiss") => {
    const pending = conflict;
    setConflict(null);
    if (action === "merge" && pending) {
      await updateItem(pending.current, pending.mutation);
    }
  }, [conflict, updateItem]);

  return { items, isLoading, error, conflict, updateItem, resolveConflict };
}
