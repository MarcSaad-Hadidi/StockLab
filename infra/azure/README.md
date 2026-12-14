# Domain events on Azure Service Bus

The API can publish SQL outbox events to the `domain-events` topic and consume
the `stocklab-receipts` subscription. Other consumers should have their own
subscriptions so they each receive a copy. The receipt consumer records delivery
metadata only. It does not send email or execute orders.

## Provisioning an isolated environment

1. Use a new namespace name, an existing resource group and the API's managed
   identity **object ID**. The deployment identity must be able to create the
   resources and assign roles. Review the Standard tier cost and network policy.
   The public Azure endpoint requires Entra authentication and TLS 1.2. Shared
   access keys are disabled. The app gets Data Sender on the topic and Data
   Receiver only on its own subscription.
2. From the repository root, check the active Azure subscription and preview
   the Bicep deployment. Replace the shell variables with environment values.

```sh
az account show --query '{subscription:id,tenant:tenantId}'
az deployment group what-if --resource-group "$RESOURCE_GROUP" \
  --template-file infra/azure/service-bus.bicep \
  --parameters namespaceName="$NAMESPACE" principalId="$PRINCIPAL_ID"
```

3. After reviewing the preview, run the same command with `create` in place
   of `what-if`. Check the `fullyQualifiedNamespace` output. Allow time for
   role propagation. Do not point this template at an existing namespace.
4. Apply the [backend migrations](../../backend/README.md) through
   `AddDomainEventReceipts`. Inspect the existing outbox backlog before enabling
   delivery. Set `ServiceBus__FullyQualifiedNamespace=<name>.servicebus.windows.net`
   and `ServiceBus__Enabled=true` on the API. Restart it with the intended
   identity available to `DefaultAzureCredential`. For user-assigned identities
   also set `AZURE_CLIENT_ID` to the identity's **client ID**.

## Verification and recovery

Run the offline communication tests from the repository root.

```sh
dotnet test backend/StockLab.sln --filter FullyQualifiedName~ServiceBusTests
```

In a disposable environment, execute one test paper trade and replay the same
order ID. Check for one row matching the returned transaction ID with both UTC
timestamps populated. This checks broker delivery as well as the sender.

```sql
SELECT TOP (20) o.EventId, o.EventType, o.Failures, o.PublishedAtUtc, r.ReceivedAtUtc
FROM DomainEventOutbox AS o
LEFT JOIN DomainEventReceipts AS r ON r.EventId = o.EventId
ORDER BY o.OccurredAtUtc DESC;
```

- A publisher claims up to 50 due rows per cycle, one at a time. Send failures
  retry from 10 seconds up to 15 minutes. A crash releases a claim after two
  minutes. Alert on old unpublished rows or a growing failure count.
- Delivery is at least once. The topic deduplicates by event ID for one hour.
  The receiver commits a unique receipt before completion. A matching redelivery
  is safe. Reusing an ID with a different body goes to the dead-letter queue.
- Invalid envelopes are dead-lettered immediately. A database failure abandons
  delivery. The subscription dead-letters after five failed deliveries or on
  expiry (14 days). Monitor the subscription's active and dead-letter counts.
  Inspect failures under restricted access. Never copy bodies into logs or tickets.
  Repair the cause before replay. Resending the same ID to the topic within the
  duplicate window can be suppressed and later replays reach every subscription.
- To pause the integration, disable `ServiceBus__Enabled` and restart. Outbox
  writes continue. Monitor database storage and subscription expiry during
  downtime. Preserve receipt IDs and model event IDs for deduplication.
