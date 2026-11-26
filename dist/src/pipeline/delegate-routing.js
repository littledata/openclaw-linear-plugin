/** State-driven transfer between configured Linear agent app users. */
/** Read the routing block from plugin configuration. */
export function delegateRoutingConfig(cfg) {
    return cfg?.delegateRouting ?? {};
}
/**
 * Resolve the logical delegate owner configured for a Linear workflow state.
 * State matching is case-insensitive so profiles can share one policy even
 * when teams use slightly different capitalization.
 * @param stateOwners - workflow-state name to logical owner mapping
 * @param state - current Linear workflow-state name
 * @returns the configured logical owner, when one exists
 */
export function resolveDelegateOwnerForState(stateOwners, state) {
    const wanted = state.trim().toLocaleLowerCase();
    return Object.entries(stateOwners).find(([name]) => name.trim().toLocaleLowerCase() === wanted)?.[1];
}
function includesState(states, state) {
    const wanted = state.trim().toLocaleLowerCase();
    return states.some((name) => name.trim().toLocaleLowerCase() === wanted);
}
/**
 * Transfer a ticket from this profile to the configured owner for its current
 * workflow state. A ticket currently delegated to this profile can be handed
 * off; when the target owner is listed in `manualOwners`, the profile releases
 * its delegation instead and leaves the hand-off to a person. An un-delegated ticket can be claimed only when its state is explicitly
 * listed in `selfDelegateStates` and this profile owns that state. Human- and
 * peer-delegated tickets are untouched.
 * @param config - routing configuration shared by the cooperating profiles
 * @param issue - issue fields present in the webhook
 * @param linearApi - minimal Linear API surface used for enrichment and transfer
 * @returns the routing action taken
 */
export async function routeDelegateForState(config, issue, linearApi) {
    if (!config.enabled)
        return { action: "disabled" };
    const selfOwner = config.selfOwner?.trim();
    const owners = config.owners ?? {};
    const stateOwners = config.stateOwners ?? {};
    const selfDelegateId = selfOwner ? owners[selfOwner] : undefined;
    if (!selfOwner || !selfDelegateId || Object.keys(stateOwners).length === 0) {
        return { action: "ignored" };
    }
    let current = issue;
    let currentDelegateId = issue.delegateId ?? issue.delegate?.id ?? undefined;
    let state = issue.state?.name ?? undefined;
    if (!currentDelegateId || !state) {
        current = await linearApi.getIssueDetails(issue.id);
        currentDelegateId = current.delegateId ?? current.delegate?.id ?? undefined;
        state = current.state?.name ?? undefined;
    }
    if (!state)
        return { action: "ignored" };
    const toOwner = resolveDelegateOwnerForState(stateOwners, state);
    const targetDelegateId = toOwner ? owners[toOwner] : undefined;
    if (!toOwner || !targetDelegateId)
        return { action: "unchanged" };
    if (!currentDelegateId) {
        if (toOwner !== selfOwner ||
            !includesState(config.selfDelegateStates ?? [], state)) {
            return { action: "ignored" };
        }
        await linearApi.updateIssue(issue.id, { delegateId: selfDelegateId });
        return {
            action: "self-delegated",
            owner: selfOwner,
            delegateId: selfDelegateId,
            state,
        };
    }
    if (currentDelegateId !== selfDelegateId)
        return { action: "ignored" };
    if (targetDelegateId === currentDelegateId) {
        return { action: "unchanged" };
    }
    if (includesState(config.manualOwners ?? [], toOwner)) {
        await linearApi.updateIssue(issue.id, { delegateId: null });
        return { action: "released", fromOwner: selfOwner, toOwner, state };
    }
    await linearApi.updateIssue(issue.id, { delegateId: targetDelegateId });
    return {
        action: "transferred",
        fromOwner: selfOwner,
        toOwner,
        delegateId: targetDelegateId,
        state,
    };
}
