export interface ScopedCustomerRecords<T> {
  customerId: string;
  items: T[];
}

const EMPTY_SCOPED_RECORDS: readonly never[] = Object.freeze([]);

/**
 * Privacy-safe selector for customer-scoped secondary datasets (e.g., communication history).
 * Never returns records belonging to a different customer ID than the currently displayed profile.
 * Returns a referentially stable empty array on mismatch so React.memo / useMemo stay stable.
 */
export function selectScopedCustomerRecords<T>(
  scoped: ScopedCustomerRecords<T> | null | undefined,
  displayedCustomerId: string | null | undefined
): T[] {
  if (!scoped || !displayedCustomerId || scoped.customerId !== displayedCustomerId) {
    return EMPTY_SCOPED_RECORDS as unknown as T[];
  }
  return scoped.items;
}

export interface Customer360ParallelLoadOptions<TProfile, TSpace, TComm> {
  forceRefresh?: boolean;
  onStart?: (meta: { epoch: number; customerId: string; isSwitchingCustomer: boolean }) => void;
  /** Invoked when a repeated click on the same in-flight customer is deduplicated (no duplicate network calls). */
  onDuplicateInFlight?: (meta: { epoch: number; customerId: string }) => void;
  fetchProfile: (customerId: string, epoch: number) => Promise<TProfile>;
  fetchPersonalSpace: (customerId: string, epoch: number) => Promise<TSpace>;
  fetchCommHistory: (customerId: string, epoch: number) => Promise<TComm>;
  onProfileSuccess: (profile: TProfile, meta: { epoch: number; customerId: string }) => void;
  onProfileError: (error: unknown, meta: { epoch: number; customerId: string }) => void;
  onProfileFinally?: (meta: { epoch: number; customerId: string }) => void;
  onPersonalSpaceSuccess?: (space: TSpace, meta: { epoch: number; customerId: string }) => void;
  onPersonalSpaceError?: (error: unknown, meta: { epoch: number; customerId: string }) => void;
  onPersonalSpaceFinally?: (meta: { epoch: number; customerId: string }) => void;
  onCommHistorySuccess?: (history: TComm, meta: { epoch: number; customerId: string }) => void;
  onCommHistoryError?: (error: unknown, meta: { epoch: number; customerId: string }) => void;
  onCommHistoryFinally?: (meta: { epoch: number; customerId: string }) => void;
}

export interface Customer360ParallelLoadResult<TProfile, TSpace, TComm> {
  skippedDuplicate: boolean;
  epoch: number;
  customerId: string;
  profile?: PromiseSettledResult<TProfile>;
  personalSpace?: PromiseSettledResult<TSpace>;
  commHistory?: PromiseSettledResult<TComm>;
}

/**
 * Coordinates parallel Customer 360 data loading with strict request-identity
 * protection (epoch + activeCustomerId + React StrictMode-safe activate/dispose lifecycle).
 *
 * Guarantees:
 * - Main profile, personal space, and communication history execute concurrently via Promise.allSettled.
 * - Each slice commits immediately when its own promise settles (optional requests never block main profile).
 * - Slow responses from Customer A can never overwrite Customer B.
 * - Responses arriving after close() or unmount dispose() are silently ignored.
 * - React StrictMode mount -> cleanup (dispose) -> remount (activate) keeps prior requests invalidated
 *   while allowing new Customer 360 loads to proceed normally.
 * - Duplicate rapid clicks on the same customer while already in-flight are deduplicated unless forceRefresh=true,
 *   while still running onDuplicateInFlight for local UI intents (e.g. opening WhatsApp composer).
 */
export function createCustomer360LoadCoordinator() {
  let epoch = 0;
  let activeCustomerId: string | null = null;
  let inFlightCustomerId: string | null = null;
  let inFlightEpoch: number | null = null;
  let disposed = false;

  const isCurrent = (reqEpoch: number, customerId: string): boolean =>
    !disposed && epoch === reqEpoch && activeCustomerId === customerId;

  const close = () => {
    epoch += 1;
    activeCustomerId = null;
    inFlightCustomerId = null;
    inFlightEpoch = null;
  };

  /**
   * Re-arms the coordinator on mount / React StrictMode remount.
   * Previously invalidated requests stay invalidated because dispose() bumped `epoch`
   * and cleared `activeCustomerId`.
   */
  const activate = () => {
    disposed = false;
  };

  const dispose = () => {
    disposed = true;
    close();
  };

  const openCustomer = async <TProfile, TSpace, TComm>(
    customerId: string,
    opts: Customer360ParallelLoadOptions<TProfile, TSpace, TComm>
  ): Promise<Customer360ParallelLoadResult<TProfile, TSpace, TComm>> => {
    if (disposed) {
      return { skippedDuplicate: true, epoch, customerId };
    }

    // Deduplicate repeated clicks on the exact same customer while its load is already in-flight
    if (!opts.forceRefresh && inFlightCustomerId === customerId && activeCustomerId === customerId && inFlightEpoch === epoch) {
      opts.onDuplicateInFlight?.({ epoch, customerId });
      return { skippedDuplicate: true, epoch, customerId };
    }

    const isSwitchingCustomer = activeCustomerId !== customerId;
    epoch += 1;
    const reqEpoch = epoch;
    activeCustomerId = customerId;
    inFlightCustomerId = customerId;
    inFlightEpoch = reqEpoch;
    const meta = { epoch: reqEpoch, customerId };

    opts.onStart?.({ epoch: reqEpoch, customerId, isSwitchingCustomer });

    const profileTask = Promise.resolve()
      .then(() => opts.fetchProfile(customerId, reqEpoch))
      .then(profile => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onProfileSuccess(profile, meta);
        }
        return profile;
      })
      .catch(err => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onProfileError(err, meta);
        }
        throw err;
      })
      .finally(() => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onProfileFinally?.(meta);
        }
      });

    const spaceTask = Promise.resolve()
      .then(() => opts.fetchPersonalSpace(customerId, reqEpoch))
      .then(space => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onPersonalSpaceSuccess?.(space, meta);
        }
        return space;
      })
      .catch(err => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onPersonalSpaceError?.(err, meta);
        }
        throw err;
      })
      .finally(() => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onPersonalSpaceFinally?.(meta);
        }
      });

    const commTask = Promise.resolve()
      .then(() => opts.fetchCommHistory(customerId, reqEpoch))
      .then(history => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onCommHistorySuccess?.(history, meta);
        }
        return history;
      })
      .catch(err => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onCommHistoryError?.(err, meta);
        }
        throw err;
      })
      .finally(() => {
        if (isCurrent(reqEpoch, customerId)) {
          opts.onCommHistoryFinally?.(meta);
        }
      });

    const [profile, personalSpace, commHistory] = await Promise.allSettled([profileTask, spaceTask, commTask]);

    if (inFlightEpoch === reqEpoch) {
      inFlightCustomerId = null;
      inFlightEpoch = null;
    }

    return {
      skippedDuplicate: false,
      epoch: reqEpoch,
      customerId,
      profile,
      personalSpace,
      commHistory,
    };
  };

  return {
    openCustomer,
    isCurrent,
    activate,
    close,
    dispose,
    getEpoch: () => epoch,
    getActiveCustomerId: () => activeCustomerId,
    isDisposed: () => disposed,
  };
}
