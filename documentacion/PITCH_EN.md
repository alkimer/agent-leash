# Agent-Leash · How much could one malicious instruction cost?

[Español](PITCH_ES.md) · [Slide deck](PITCH_EN.pdf) · [Technical guide](../Readme_EN.md) · [Live demo](https://agentleash.neurentia.tech/)

## 1 · An invoice that passes the first check

Imagine you run Treasury. You gave an agent 1,000 tADA to work with two approved vendors. An invoice instructs the Data subagent to send 40 to vendor B.

The amount is within the payment cap. Your company approved B. Would you authorize the transfer?

One detail changes the decision. **Data can only pay A.** With Agent-Leash, the Cardano contract rejects the payment to B even if the AI follows the instruction.

## 2 · How much is exposed?

![The coordinator retains 100 tADA, delegates 200 to Data and 700 to Compute.](entrega/assets/mission-EN.png)

Change the invoice. This time it asks Data to pay A. The contract cannot tell whether the vendor delivered the service. The agent could make repeated valid payments of up to 50 tADA each.

That is where the budget split matters. With the Data credential alone, exposure is bounded by the 200 tADA allocated to that mission. **The other 800 remain out of reach.** The Sponsor covers fees separately.

The [Cardano developer portal](https://developers.cardano.org/x402/#spending-control) proposes enforcing budgets on-chain. We extended that idea to teams of agents. Each delegation divides existing funds and can only preserve or narrow permissions.

## 3 · What we have demonstrated

The invoice is illustrative. In a live closure trial on Cardano preprod, Treasury recovered **150 tADA through eight closures** across several batches. The service revoked all eight credentials. In a separate Yaci test, the validator rejected a payment above its cap.

The [technical evidence](../Readme_EN.md#preprod-evidence) lists blocks, fees and what each test established. The MVP uses test funds and the service holds the keys.

## 4 · Why a company would pay

Our first buyer would be a treasury lead already paying recurring vendors in ADA. We want to measure how much time the team spends reviewing payments that meet the same rules week after week.

We propose charging each organization for managed operations, credential administration, reconciliation and support. We would recruit three 30-day pilots through Cardano agent integrators. At USD 30 per hour, saving ten hours a month would justify a USD 300 subscription on time savings alone.

## 5 · Testing the business case

At USD 300 per account per month and USD 100 in variable costs, each customer contributes USD 200 toward fixed costs. With USD 10,000 in monthly overhead, we would break even at 50 organizations. If service costs rise to USD 150 per account, we need 67.

These are assumptions. Pilots should measure savings, delivery costs and willingness to pay. Before handling real funds, we need stronger recovery after failures, secure credential delivery, custody safeguards and an independent audit.

**AI can make mistakes. Treasury decides in advance how much capital is at stake.**

Ariel Niz and Marco Ustarroz · Neurentia
