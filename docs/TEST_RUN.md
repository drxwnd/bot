# Test run: the whole money trail on the live site, with fake money

The live site is still on Stripe **test** keys (checked 15 Dec 2026), so nothing here costs real money.
Do this once now. Then, after you switch to live keys, do it once more with a real $80 job on your own card.

It takes about 20 minutes. You need two email addresses. With Gmail, one inbox works for both:
`yourname+customer@gmail.com` and `yourname+tradie@gmail.com` both arrive in `yourname@gmail.com`.

## 0. Let the test customer pay (2 minutes)

While the keys are test keys, only emails listed in `TEST_PAYERS` can pay (so a real visitor never
meets a test checkout). In PowerShell, in the `tradebench` folder, run this with your customer email:

```powershell
& "$HOME\.fly\bin\flyctl.exe" secrets set TEST_PAYERS=yourname+customer@gmail.com --app trade-bench
```

## 1. Tradie side (5 minutes)

1. Open trade-bench.com in a **private window** and sign up as a tradie with `+tradie`.
   Confirm the email.
2. Fill in the business details. Use any real-looking ABN (the format is checked) and an insurance
   expiry date in the future.
3. In your own normal window (admin), open **Admin** and **Approve** the tradie.
4. Back in the private window, open **Dashboard › Payouts** and connect payouts. Stripe's test
   form accepts fake details:
   - phone `000 000 0000`, SMS code `000000`
   - date of birth `01/01/1901`, any address in WA
   - bank: BSB `110-000`, account `000123456`
   - if it asks for ID, choose the test document option
5. Check **Payouts** now says payouts are on.

## 2. Customer side (5 minutes)

1. In another private window, post a quick job (e.g. **Oven swap**) and sign up with `+customer`
   on the same form. Confirm the email.
2. In the tradie window, open the job from **Find jobs** and send an **$80** quote. Check the
   payout preview says $65 (the fee is $15 minimum).
3. In the customer window, **Accept** the quote, then **Pay**. Card `4242 4242 4242 4242`,
   any future expiry, any CVC.
4. Check: the job says the money is **held**; both of you got emails; the tradie can now see the
   customer's phone and address.

## 3. Messages and sign-off (3 minutes)

1. Send a message each way. Try putting a phone number in one before paying on another job:
   it should be refused.
2. Customer: **Job's done, release payment**. Because this tradie is new, the payout is
   scheduled for 7 days' time (the hold).
3. You (Admin › Payments): press **Release** to pay it out now instead of waiting.
4. Check in Stripe (test mode) › **Connect › Accounts**: the tradie's account shows a $65
   transfer. Your balance shows the fees.

## 4. Reviews (5 minutes)

1. Customer: leave a review on the finished job. It should say it's being checked.
2. You: **Admin › Reviews**. You'll see it with its device details. Approve it. It appears on
   the tradie's profile and the tradie gets an email.
3. Tradie: **Reviews** page: copy the review link. Open it in a third private window and leave
   an "outside" review with another email address (e.g. `yourname+friend@gmail.com`). Click the
   confirm link in the email. In Admin › Reviews it will show red flags (same internet as the
   tradie, probably the same device). That's the fake-review check working. Reject it.

## 5. Refund (2 minutes)

Do one more job and payment, then in **Admin › Payments** press **Refund in full**. Check the
customer gets the email and Stripe shows the refund.

## When you're done

- Remove the test payer: `& "$HOME\.fly\bin\flyctl.exe" secrets unset TEST_PAYERS --app trade-bench`
- Delete the test accounts if you like (ask Claude), or keep them for the live-key test.
- Switching to live: put the live keys in with `scripts\set-fly-keys.ps1` (live secret key and
  both webhook secrets), then repeat steps 1 to 3 with a real $80 job and your own card. Stripe
  keeps its card fee (about $1.70), even if you refund.
