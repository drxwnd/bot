// Email templates. Each returns { subject, text, html }. Keep the wording plain and short: people
// read these on their phone between jobs.

const crypto = require('crypto');
const config = require('./config');
const C = require('./constants');
const { money, formatAbn, customerFeeFor, perthDate } = require('./helpers');

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const url = (path) => config.siteUrl + path;

// Signed link for turning off job alerts and reminders, so it works without logging in.
function unsubscribeToken(userId) {
  return crypto.createHmac('sha256', config.sessionSecret).update(`unsubscribe:${userId}`).digest('base64url').slice(0, 24);
}
const unsubscribeUrl = (userId) => url(`/unsubscribe?u=${userId}&t=${unsubscribeToken(userId)}`);
// For the List-Unsubscribe header: mail apps POST here when someone taps their own Unsubscribe button.
const oneClickUrl = (userId) => url(`/unsubscribe/one-click?u=${userId}&t=${unsubscribeToken(userId)}`);

// lines: strings (paragraphs) or { rows: [[label, value], ...] } for a small table.
function layout({ subject, heading, lines, button, footer, unsubscribe }) {
  const textParts = [heading, ''];
  const htmlParts = [];
  for (const line of lines) {
    if (typeof line === 'string') {
      textParts.push(line, '');
      htmlParts.push(`<p style="margin:0 0 16px;font-size:15px;line-height:1.55;color:#3d3b36">${esc(line)}</p>`);
    } else if (line.rows) {
      for (const [k, v] of line.rows) textParts.push(`${k}: ${v}`);
      textParts.push('');
      htmlParts.push(
        `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid #d9d4c8">` +
          line.rows
            .map(
              ([k, v], i) =>
                `<tr><td style="padding:10px 0;border-bottom:1px solid #d9d4c8;font-size:14px;color:#6e6b63">${esc(k)}</td>` +
                `<td style="padding:10px 0;border-bottom:1px solid #d9d4c8;font-size:14px;text-align:right;color:#1c1b18;${i === line.rows.length - 1 && line.total ? 'font-weight:700' : ''}">${esc(v)}</td></tr>`,
            )
            .join('') +
          `</table>`,
      );
    }
  }
  if (button) {
    textParts.push(`${button.label}: ${button.href}`, '');
    htmlParts.push(
      `<p style="margin:24px 0 8px"><a href="${esc(button.href)}" style="display:inline-block;background:#c8461b;color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:12px 22px;border-radius:3px">${esc(button.label)}</a></p>`,
    );
  }
  const abn = config.businessAbn ? ` ABN ${formatAbn(config.businessAbn)}.` : '';
  const foot = [(footer ? footer + ' ' : '') + `${config.siteName}, Perth, Western Australia.${abn} Reply to this email if you need a hand.`];
  if (unsubscribe) foot.push(`Don't want these? Turn them off: ${unsubscribeUrl(unsubscribe)}`);
  textParts.push('--', ...foot);

  const html = `<!doctype html><html><body style="margin:0;padding:0;background:#f5f3ee">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3ee"><tr><td align="center" style="padding:28px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;font-family:Helvetica,Arial,sans-serif">
<tr><td style="padding:0 4px 16px;font-size:18px;font-weight:700;color:#1c1b18;letter-spacing:-0.02em">${esc(config.siteName.toLowerCase())}</td></tr>
<tr><td style="background:#fffefb;border:1px solid #d9d4c8;border-radius:4px;padding:28px 28px 20px">
<h1 style="margin:0 0 16px;font-size:21px;line-height:1.3;color:#1c1b18">${esc(heading)}</h1>
${htmlParts.join('\n')}
</td></tr>
<tr><td style="padding:16px 4px;font-size:12px;line-height:1.5;color:#6e6b63">${esc(foot[0])}${
    unsubscribe ? `<br><a href="${esc(unsubscribeUrl(unsubscribe))}" style="color:#6e6b63">Turn off job alerts and reminders</a>` : ''
  }</td></tr>
</table></td></tr></table></body></html>`;

  return { subject, text: textParts.join('\n'), html, ...(unsubscribe ? { listUnsubscribe: oneClickUrl(unsubscribe) } : {}) };
}

const jobNo = (job) => `#${String(job.id).padStart(4, '0')}`;
const place = (job) => `${job.suburb} ${job.postcode}`;

const T = {
  // `kind`: 'first' for a Pro member's first look at a bigger job, 'boosted' when the customer paid
  // to boost it, 'invite' when the customer asked this tradie to quote.
  newJob: (tradie, job, kind = null) =>
    layout({
      subject: {
        first: `Pro first look: ${C.tradeName[job.trade].toLowerCase()} job in ${job.suburb}: ${job.title}`,
        boosted: `Wants quotes fast: ${C.tradeName[job.trade].toLowerCase()} job in ${job.suburb}: ${job.title}`,
        invite: `A customer asked you to quote: ${job.title} in ${job.suburb}`,
      }[kind] || `New ${C.tradeName[job.trade].toLowerCase()} job in ${job.suburb}: ${job.title}`,
      heading: job.title,
      lines: [
        ...(kind === 'first' ? [`As a Pro member you're seeing this ${config.earlyAccessHours} hours before other tradies. Quote now to get in first.`] : []),
        ...(kind === 'boosted' ? ["The customer boosted this job because they want quotes soon. It's at the top of the job board for the next few days."] : []),
        ...(kind === 'invite' ? ["The customer saw your profile and asked you to quote on their job."] : []),
        { rows: [['Trade', C.tradeName[job.trade]], ['Where', place(job)], ['Budget', C.budgetName[job.budget]], ['When', C.timingName[job.timing]], ['For', C.sectorName[job.sector]]] },
        ...(job.description ? [job.description.length > 400 ? job.description.slice(0, 400) + '…' : job.description] : []),
        'Quoting is free. The first good quotes usually win, so get in early.',
      ],
      button: { label: 'See the job and quote', href: url(`/jobs/${job.id}`) },
      footer: `You're getting this because you do ${C.tradeName[job.trade].toLowerCase()} in ${C.regionName[job.region]} on ${config.siteName}.`,
      unsubscribe: tradie.id,
    }),

  // `updated` when a tradie changes a quote they'd already sent, so it doesn't read as a second tradie.
  quoteReceived: (customer, job, quote, business, count, updated = false) => {
    // The price shown is what the customer would pay, service fee included.
    const fee = customerFeeFor(quote.amount_cents);
    const total = money(quote.amount_cents + fee);
    return layout({
      subject: updated ? `${business} updated their quote: ${total}` : `New quote for your job: ${total} from ${business}`,
      heading: updated ? `${business} updated their quote to ${total}` : `${business} quoted ${total}`,
      lines: [
        ...(fee ? [`That's ${money(quote.amount_cents)} for the job plus a ${money(fee)} Tradebench service fee.`] : []),
        updated
          ? `For your job "${job.title}" in ${job.suburb}. This replaces the price they sent before.`
          : `For your job "${job.title}" in ${job.suburb}. ${count > 1 ? `You now have ${count} quotes to compare.` : "It's your first quote. More usually follow within a day or two."}`,
        quote.message.length > 300 ? quote.message.slice(0, 300) + '…' : quote.message,
        "You don't have to accept any quote. When you do, you pay and we hold the money until the job's done.",
      ],
      button: { label: 'Compare quotes', href: url(`/jobs/${job.id}`) },
    });
  },

  quoteAccepted: (tradie, job, quote) =>
    layout({
      subject: `You won the job: ${job.title}`,
      heading: 'Your quote was accepted',
      lines: [
        `The customer accepted your quote of ${money(quote.amount_cents)} for "${job.title}" in ${job.suburb}.`,
        "They've been asked to pay now. We'll email you as soon as the money is held, so wait for that before you start.",
      ],
      button: { label: 'View the job', href: url(`/jobs/${job.id}`) },
    }),

  quoteDeclined: (tradie, job) =>
    layout({
      subject: `Job filled: ${job.title}`,
      heading: 'The customer went with another quote',
      lines: [
        `Thanks for quoting on "${job.title}" in ${job.suburb}. The customer picked someone else this time.`,
        'New jobs come in every day. Keep your profile up to date, as customers look at it when comparing quotes.',
      ],
      button: { label: 'Browse open jobs', href: url('/jobs') },
    }),

  // The customer closed a job this tradie had quoted on. `accepted` if theirs was the quote they'd picked.
  jobClosed: (tradie, job, accepted) =>
    layout({
      subject: `Job closed: ${job.title}`,
      heading: 'The customer closed this job',
      lines: [
        accepted
          ? `The customer has closed "${job.title}" in ${job.suburb} before paying, so it won't go ahead. Don't start any work on it.`
          : `The customer has closed "${job.title}" in ${job.suburb}, so it's no longer taking quotes. There's nothing you need to do.`,
        'New jobs come in every day, and we email you when one matches your trades and areas.',
      ],
      button: { label: 'Browse open jobs', href: url('/jobs') },
    }),

  reviewReceived: (tradie, job, review, customerName) =>
    layout({
      subject: `New ${review.rating}-star review: ${job.title}`,
      heading: `${customerName} left you a ${review.rating}-star review`,
      lines: [
        `${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)} for "${job.title}" in ${job.suburb}.`,
        ...(review.comment ? [`"${review.comment.length > 500 ? review.comment.slice(0, 500) + '…' : review.comment}"`] : []),
        "It's on your public profile now. You can post one reply, which shows under the review.",
      ],
      button: { label: 'Reply to it', href: url('/dashboard/reviews') },
    }),

  paidToTradie: (tradie, job, payment, payout) =>
    layout({
      subject: `Paid: ${money(payment.amount_cents)} held for ${job.title}`,
      heading: "The customer has paid. You're good to go.",
      lines: [
        `${money(payment.amount_cents)} is held for "${job.title}" in ${job.suburb}. The customer's contact details and the full address are on the job page.`,
        { rows: [['Quote', money(payment.amount_cents)], ['Our fee', `−${money(payment.fee_cents)}`], ['You get', money(payout)]], total: true },
        "When the customer signs the job off, it's paid out to your bank. Make sure your payouts are set up so there's no delay.",
      ],
      button: { label: 'Open the job', href: url(`/jobs/${job.id}`) },
    }),

  paymentReceipt: (customer, job, payment, business) =>
    layout({
      subject: `Payment received for ${job.title}`,
      heading: 'Payment received and held',
      lines: [
        `Thanks. We're holding ${money(payment.amount_cents + payment.customer_fee_cents)} for "${job.title}". ${business} has been told to go ahead, and now has your contact details to arrange a time.`,
        { rows: [
          ['Job', `${jobNo(job)} ${job.title}`],
          ['Tradie', business],
          ...(payment.customer_fee_cents
            ? [['Quote', money(payment.amount_cents)], ['Tradebench service fee', money(payment.customer_fee_cents)]]
            : []),
          ['Paid', money(payment.amount_cents + payment.customer_fee_cents)],
        ], total: true },
        "Nothing goes to the tradie until you tell us the job's done. If something goes wrong, reply to this email before you release the payment.",
        ...(payment.customer_fee_cents ? ["If the job is refunded, the quote amount comes back to you. The service fee isn't refundable once work has started."] : []),
      ],
      button: { label: 'View the job', href: url(`/jobs/${job.id}`) },
    }),

  releasedToTradie: (tradie, job, payment, payout) =>
    layout({
      subject: `${money(payout)} is on its way to you`,
      heading: `${money(payout)} is on its way`,
      lines: [
        `The customer signed off "${job.title}". We've sent your payout to Stripe, and it usually lands in your bank within 2 business days.`,
        { rows: [['Quote', money(payment.amount_cents)], ['Our fee', `−${money(payment.fee_cents)}`], ['Paid out', money(payout)]], total: true },
        "Good reviews win more work. If they leave one, it goes on your profile once we've checked it.",
      ],
      button: { label: 'View the job', href: url(`/jobs/${job.id}`) },
    }),

  releaseScheduled: (tradie, job, payment, payout, due) =>
    layout({
      subject: `Signed off: ${money(payout)} goes to you on ${perthDate(due)}`,
      heading: 'The customer signed off the job',
      lines: [
        `"${job.title}" is signed off. We hold every payment for a few days after it's made, to protect you and the customer from card fraud, so your payout goes to Stripe on ${perthDate(due)}. It usually lands in your bank within 2 business days after that.`,
        { rows: [['Quote', money(payment.amount_cents)], ['Our fee', `−${money(payment.fee_cents)}`], ['Coming to you', money(payout)]], total: true },
      ],
      button: { label: 'View the job', href: url(`/jobs/${job.id}`) },
    }),

  newMessage: (recipient, job, fromName, body, link) =>
    layout({
      subject: `New message from ${fromName} about "${job.title}"`.slice(0, 150),
      heading: `${fromName} sent you a message`,
      lines: [
        `About "${job.title}":`,
        body.length > 600 ? `${body.slice(0, 600)}…` : body,
        'Reply on the site so the conversation stays with the job. It helps us sort things out if anything goes wrong.',
      ],
      button: { label: 'Read and reply', href: link },
    }),

  reviewRequest: (customer, job, business) =>
    layout({
      subject: `How did ${business} go?`,
      heading: `How did ${business} go?`,
      lines: [
        `You've released the payment for "${job.title}". A quick review helps the next person pick a good tradie, and helps good tradies win more work.`,
      ],
      button: { label: 'Leave a review', href: url(`/jobs/${job.id}#review`) },
    }),

  refunded: (customer, job, payment) =>
    layout({
      subject: `Refund for ${job.title}`,
      heading: "We've refunded your payment",
      lines: [
        `${money(payment.refunded_cents ?? payment.amount_cents)} has been refunded to your card for "${job.title}". It usually shows up within 5 to 10 business days, depending on your bank.`,
        ...(payment.customer_fee_cents && (payment.refunded_cents ?? payment.amount_cents) < payment.amount_cents + payment.customer_fee_cents
          ? [`The ${money(payment.customer_fee_cents)} Tradebench service fee isn't refunded, as our part of the job was done.`]
          : []),
      ],
      button: { label: 'Post another job', href: url('/jobs/new') },
    }),

  refundedTradie: (tradie, job) =>
    layout({
      subject: `Job cancelled: ${job.title}`,
      heading: 'This job has been cancelled',
      lines: [
        `The customer's payment for "${job.title}" has been refunded, so the job is off and nothing will be paid out for it.`,
        "Please don't start (or carry on with) any work on it. If you've already bought materials or done work, reply to this email and we'll help sort it out with the customer.",
      ],
      button: { label: 'Find more jobs', href: url('/jobs') },
    }),

  tradieApproved: (tradie, business, profile = null) =>
    layout({
      subject: `${business} is approved. Start quoting.`,
      heading: "You're approved",
      lines: [
        `We've checked your ${profile && profile.abn ? 'ABN and insurance' : 'insurance'}, and ${business} can now quote on jobs. We'll email you when a job comes up that matches your trades and areas.`,
        ...(profile && profile.founding_pro_at
          ? [`As one of our first tradies, you've got Pro free until ${perthDate(`${String(profile.pro_until).replace(' ', 'T')}Z`)}: a first look at bigger jobs before anyone else, and you're shown first (marked Featured) when customers look for tradies. Nothing to pay, and it just ends; it won't roll into a paid plan.`]
          : []),
        "One more step so you get paid without delay: connect your bank through Stripe. It takes about 5 minutes.",
      ],
      button: { label: 'Set up payouts', href: url('/dashboard/payouts') },
    }),

  tradieRejected: (tradie, business, reason = '') =>
    layout({
      subject: `About your ${config.siteName} application`,
      heading: "We couldn't approve your account yet",
      lines: [
        reason ? `We weren't able to approve ${business}. The reason: ${reason}` : `We weren't able to confirm everything for ${business}.`,
        "Fix that on your business profile and save it, and we'll check it again, usually within a business day. Not sure what's wrong? Use \"Ask us why\" on that page, or reply to this email.",
      ],
      button: { label: 'Update your details', href: url('/dashboard/profile') },
    }),

  newTradieForReview: (admin, tradie, profile) =>
    layout({
      subject: `New tradie to check: ${profile.business_name}`,
      heading: `${profile.business_name} wants to join`,
      lines: [
        { rows: [['Name', tradie.name], ['Email', tradie.email], ['ABN', profile.abn ? formatAbn(profile.abn) : 'None given (no Verified badge)'], ['Trades', profile.trades.split(',').map((t) => C.tradeName[t]).join(', ')], ['Licence', profile.licence_no || 'None given'], ['Insurer', `${profile.insurer || '?'} (expires ${profile.insurance_expiry || '?'})`]] },
        'Check the ABN on abr.business.gov.au and the licence with Building and Energy WA before approving.',
      ],
      button: { label: 'Review in admin', href: url('/admin/tradies') },
    }),

  disputeOpened: (admin, job, payment) =>
    layout({
      subject: `Card dispute on job ${jobNo(job)}: action needed`,
      heading: 'A customer has disputed a card payment',
      lines: [
        `The payment of ${money(payment.amount_cents + payment.customer_fee_cents)} for "${job.title}" has been disputed with the customer's bank. Release is blocked until it's sorted.`,
        'Respond in the Stripe dashboard (Payments > Disputes) before the deadline, with the quote, messages and any photos of the finished work.',
      ],
      button: { label: 'Open Stripe disputes', href: 'https://dashboard.stripe.com/disputes' },
    }),

  teamInvite: (invite, businessName, link) =>
    layout({
      // Names are typed in by whoever signs up, so they stay out of the subject line.
      subject: `You've been invited to a team on ${config.siteName}`,
      heading: `Join ${businessName} on ${config.siteName}`,
      lines: [`Hi ${invite.name}, you've been added to the ${businessName} team. Set a password to get started.`],
      button: { label: 'Accept the invite', href: link },
    }),

  verifyEmail: (user, link) =>
    layout({
      subject: `Confirm your email for ${config.siteName}`,
      heading: 'Confirm your email',
      lines: [
        `Hi ${user.name || 'there'}, tap the button to confirm this is your email. It gets your account its Verified badge, which ${user.role === 'tradie' ? 'customers look for when choosing who to hire, and we need it before we can approve you' : 'tradies look for when deciding which jobs to quote'}.`,
        "The link works for three days. If you didn't sign up, ignore this email.",
      ],
      button: { label: 'Confirm my email', href: link },
    }),

  twoStepEmailCode: (user, code) =>
    layout({
      subject: `Your ${config.siteName} code: ${code}`,
      heading: 'Confirm it’s you',
      lines: [
        `Someone is setting up two-step login on your ${config.siteName} admin account. If it’s you, enter this code on that page: ${code}`,
        'It works for 15 minutes. If it wasn’t you, change your password now: someone else knows it.',
      ],
    }),

  twoStepOn: (user) =>
    layout({
      subject: `Two-step login is on for your ${config.siteName} account`,
      heading: 'Two-step login is on',
      lines: [
        'Two-step login was just turned on (or moved to a new phone) for your account. Logging in now needs your password and a code from that phone.',
        `If this wasn’t you, reply to this email straight away and we’ll lock the account.`,
      ],
    }),

  passwordReset: (user, link) =>
    layout({
      subject: `Reset your ${config.siteName} password`,
      heading: 'Reset your password',
      lines: [
        'Someone asked to reset the password for this account. If it was you, use the button below. The link works for one hour.',
        "If it wasn't you, ignore this email. Your password won't change.",
      ],
      button: { label: 'Choose a new password', href: link },
    }),

  // ---- Reminders ----

  quotesWaiting: (customer, job, count) =>
    layout({
      subject: `${count} quote${count === 1 ? '' : 's'} waiting on your job`,
      heading: `You have ${count} quote${count === 1 ? '' : 's'} to look at`,
      lines: [
        `Tradies have quoted on "${job.title}". Good tradies book up fast, so have a look while the prices still stand.`,
        "Not going ahead? Close the job so tradies aren't left waiting.",
      ],
      button: { label: 'Compare quotes', href: url(`/jobs/${job.id}`) },
      unsubscribe: customer.id,
    }),

  releaseReminder: (customer, job, payment, business) =>
    layout({
      subject: `Is the job done? ${job.title}`,
      heading: `Is ${business} finished?`,
      lines: [
        `We're still holding ${money(payment.amount_cents)} for "${job.title}". If the work's done and you're happy, release the payment so ${business} gets paid.`,
        "If something isn't right, reply to this email and tell us. Don't release it until it's sorted.",
      ],
      button: { label: 'Release payment', href: url(`/jobs/${job.id}#payment`) },
    }),

  finishProfile: (tradie) =>
    layout({
      subject: 'Finish your business details to start quoting',
      heading: "You're one step from quoting",
      lines: [
        "You've made an account but we don't have your business details yet. Add your trades, areas and insurance (and ABN if you have one), and we'll check you over, usually within a business day.",
      ],
      button: { label: 'Add your details', href: url('/dashboard/profile') },
      unsubscribe: tradie.id,
    }),

  setUpPayouts: (tradie) =>
    layout({
      subject: 'Set up payouts so you can get paid',
      heading: 'Connect your bank to get paid',
      lines: [
        "You're approved to quote, but payouts aren't set up yet. Customers can't release payment to you until they are. It takes about 5 minutes through Stripe.",
      ],
      button: { label: 'Set up payouts', href: url('/dashboard/payouts') },
      unsubscribe: tradie.id,
    }),

  // `age` is how long it's been up, e.g. "4 hours" or "2 days".
  noQuotes: (admin, job, age) =>
    layout({
      subject: `No quotes after ${age}: ${job.title}`,
      heading: `Nobody has quoted on job ${jobNo(job)}`,
      lines: [
        { rows: [['Job', job.title], ['Trade', C.tradeName[job.trade]], ['Where', `${place(job)} (${C.regionName[job.region]})`], ['Posted', `${age} ago`],
          ...(job.alerted !== null && job.alerted !== undefined ? [['Tradies alerted', String(job.alerted)]] : [])] },
        "Early on, this is where you win or lose customers. Ring a few tradies who do this work and ask them to quote, or let the customer know you're on it.",
      ],
      button: { label: 'Open the job', href: url(`/jobs/${job.id}`) },
    }),

  payReminder: (customer, job, quote, business) => {
    const fee = customerFeeFor(quote.amount_cents);
    return layout({
      subject: `Pay to lock in ${business}: ${job.title}`,
      heading: `${business} is waiting on your payment`,
      lines: [
        `You accepted ${business}'s quote for "${job.title}". Pay ${money(quote.amount_cents + fee)} to lock it in${fee ? ` (${money(quote.amount_cents)} for the job plus a ${money(fee)} Tradebench service fee)` : ''}.`,
        `We hold the money until you tell us the job's done. Once it's paid, ${business} gets your details to book a time.`,
        "Changed your mind? Close the job from its page so they're not left waiting.",
      ],
      button: { label: 'Pay now', href: url(`/jobs/${job.id}#payment`) },
      unsubscribe: customer.id,
    });
  },

  // ---- For the admin, as things happen ----

  newJobForAdmin: (admin, job, customer, alerted, newAccount) =>
    layout({
      subject: alerted
        ? `New job: ${C.tradeName[job.trade]} in ${job.suburb} (${alerted} tradie${alerted === 1 ? '' : 's'} alerted)`
        : `New job, 0 MATCHES: ${C.tradeName[job.trade]} in ${job.suburb}`,
      heading: job.title,
      lines: [
        { rows: [
          ['Customer', `${customer.name}${newAccount ? ' (new account)' : ''}`],
          ...(customer.company ? [['Business', customer.company]] : []),
          ['Phone', customer.phone || 'Not given'],
          ['Email', `${customer.email}${customer.email_verified_at ? '' : ' (not confirmed yet)'}`],
          ['Trade', C.tradeName[job.trade]],
          ['Where', `${place(job)} (${C.regionName[job.region]})`],
          ['Budget', C.budgetName[job.budget]],
          ['When', C.timingName[job.timing]],
          ['Tradies alerted', String(alerted)],
        ] },
        alerted
          ? "If nobody has quoted within a day, you'll get another email."
          : "No approved tradie covers this trade and area yet. Ring someone today, or tell the customer you're finding them one.",
      ],
      button: { label: 'Open the job', href: url(`/jobs/${job.id}`) },
    }),

  newSignup: (admin, user) =>
    layout({
      subject: `New ${user.role === 'tradie' ? 'tradie' : 'customer'}: ${user.name}${user.company ? `, ${user.company}` : ''}`,
      heading: `${user.name} just signed up as a ${user.role === 'tradie' ? 'tradie' : 'customer'}`,
      lines: [
        { rows: [['Name', user.name], ['Email', user.email], ['Phone', user.phone || 'Not given'], ...(user.company ? [['Business', user.company]] : [])] },
        user.role === 'tradie'
          ? "They still need to confirm their email and add their business details. Early on, a quick call to help them finish makes a big difference."
          : "A quick hello goes a long way early on. Ask what they need done.",
      ],
      button: { label: 'Open admin', href: url('/admin/users') },
    }),

  reviewConfirm: (name, business, link) =>
    layout({
      subject: `Confirm your review of ${business}`,
      heading: 'One click to confirm your review',
      lines: [
        `Hi ${name}, thanks for reviewing ${business}. Confirm it's really you and we'll check it, then it goes on their ${config.siteName} profile.`,
        "If you didn't write a review, ignore this email and nothing will be posted.",
      ],
      button: { label: 'Confirm my review', href: link },
    }),

  reviewToCheck: (admin, business, rating, from, flagCount) =>
    layout({
      subject: `Review to check: ${rating}★ for ${business}${flagCount ? ` (${flagCount} flag${flagCount === 1 ? '' : 's'})` : ''}`,
      heading: 'A review is waiting for you',
      lines: [
        `${'★'.repeat(rating)}${'☆'.repeat(5 - rating)} for ${business}, ${from}.`,
        flagCount ? `We raised ${flagCount} warning flag${flagCount === 1 ? '' : 's'} on it. Have a look before approving.` : 'No warning flags. It still needs your OK before it goes public.',
      ],
      button: { label: 'Check reviews', href: url('/admin/reviews') },
    }),

  outsideReviewApproved: (tradie, review) =>
    layout({
      subject: `New ${review.rating}-star review on your profile`,
      heading: `${review.name.split(' ')[0]} left you a ${review.rating}-star review`,
      lines: [
        `${'★'.repeat(review.rating)}${'☆'.repeat(5 - review.rating)} for "${review.work}" in ${review.suburb}.`,
        `"${review.comment.length > 500 ? review.comment.slice(0, 500) + '…' : review.comment}"`,
        "We've checked it and it's on your public profile now. You can post one reply, which shows under the review.",
      ],
      button: { label: 'See your reviews', href: url('/dashboard/reviews') },
    }),

  licenceToCheck: (admin, tradie, business, licence) =>
    layout({
      subject: `Licence to check: ${business}`,
      heading: 'A licence to check',
      lines: [
        `${business} (${tradie.name}) added their ${C.licenceName[licence.kind].toLowerCase()}: ${licence.number}.`,
        `Look it up on the ${C.REGISTERS[C.LICENCES.find((l) => l.slug === licence.kind).register].name}, check the name matches and it's current, then mark it on the Tradies page.`,
      ],
      button: { label: 'Check it', href: url('/admin/tradies') },
    }),

  licenceChecked: (tradie, licence, trades) =>
    layout({
      subject: `Your ${C.licenceName[licence.kind].toLowerCase()} is verified`,
      heading: "You're verified",
      lines: [
        `We've checked your ${C.licenceName[licence.kind].toLowerCase()} (${licence.number}) on the register. It now shows on your profile${trades.length ? `, and you'll get ${trades.join(' and ').toLowerCase()} jobs` : ''}.`,
      ],
      button: { label: 'See jobs for you', href: url('/dashboard/jobs') },
    }),

  licenceRejected: (tradie, licence, note) =>
    layout({
      subject: `We couldn't confirm your ${C.licenceName[licence.kind].toLowerCase()}`,
      heading: "We couldn't confirm your licence",
      lines: [
        `We looked up ${licence.number} on the register and couldn't match it to you or your business${note ? `: ${note}` : '.'}`,
        "Check the number on your licence, including any letters at the start, and add it again. If you think it's right, reply to this email and we'll sort it out.",
      ],
      button: { label: 'Update your licence', href: url('/dashboard/licences') },
    }),

  supportQuestion: (admin, tradie, profile, question) =>
    layout({
      subject: `${profile.business_name} asked why they were turned down`,
      heading: 'A tradie has a question',
      lines: [
        `${tradie.name} from ${profile.business_name} asked:`,
        `"${question}"`,
        profile.reject_reason ? `You turned them down because: ${profile.reject_reason}` : 'No reason was saved when they were turned down.',
        'Reply to this email to answer them: it goes straight to them.',
      ],
      button: { label: 'Open Tradies', href: url('/admin/tradies') },
    }),

  securityAlert: (admin, text) =>
    layout({
      subject: `Security alert: ${text.slice(0, 70)}`,
      heading: 'Someone may be trying to break in',
      lines: [
        text,
        "Most of the time this is an automatic scanner and the site has already turned it away: you don't need to do anything. Worth a look if it's an admin account, a fake Stripe notice, or it keeps happening.",
      ],
      button: { label: 'Open the security page', href: url('/admin/security') },
    }),

  adminAlert: (admin, text) =>
    layout({
      subject: `Needs a look: ${text.slice(0, 70)}`,
      heading: 'Something needs a look',
      lines: [text],
      button: { label: 'Open admin', href: url('/admin/payments') },
    }),

  heldTooLong: (admin, job, payment, days) =>
    layout({
      subject: `Payment held ${days} days on job ${jobNo(job)}`,
      heading: `A payment has been held for ${days} days`,
      lines: [
        `${money(payment.amount_cents)} for "${job.title}" hasn't been released. Check in with the customer and the tradie and sort it out from the admin page.`,
      ],
      button: { label: 'Open admin', href: url('/admin/payments') },
    }),
};

module.exports = { ...T, unsubscribeToken, unsubscribeUrl, oneClickUrl };
