export const metadata = {
  title: 'Terms of Service - Wehoware Technologies',
  description: 'The terms that govern use of the Wehoware platform.',
};

const sections = [
  {
    title: '1. Acceptance of Terms',
    body: `These Terms of Service (the "Terms") govern access to and use of the Wehoware platform at app.wehoware.ca (the "Service"), operated by Wehoware Technologies ("we", "us", "our"). By creating an account or using the Service, you agree to these Terms. If you use the Service on behalf of an organization, you represent that you have authority to bind that organization, and "you" refers to that organization.`,
  },
  {
    title: '2. The Service',
    body: `The Service is a business management platform providing client management, content management, CRM, appointment scheduling, and social media management features. We may add, modify, or discontinue features with notice where reasonably possible. Access is provided on a subscription or contractual basis as agreed between your organization and us.`,
  },
  {
    title: '3. Accounts and Responsibilities',
    list: [
      'You are responsible for maintaining the confidentiality of your login credentials and for all activity under your account.',
      'You must provide accurate account information and keep it up to date.',
      'You are responsible for the data, content, and materials you enter into or publish through the Service ("Your Content"), including having the rights and consents needed to use it.',
      'You must not use the Service for unlawful purposes, spam, harassment, infringement, or to violate the terms of any third-party platform you connect.',
    ],
  },
  {
    title: '4. Connected Social Media Accounts',
    body: `When you connect a social media account (Facebook, Instagram, Twitter/X, TikTok), you authorize us to access and act on that account within the permissions you grant, solely to provide the features you use — publishing posts you create or schedule, syncing conversations into the unified inbox, and retrieving analytics. You remain responsible for complying with each platform's own terms and policies. You may disconnect an account at any time from the Social Media settings, after which we stop accessing it.`,
  },
  {
    title: '5. Your Content',
    body: `You retain all ownership of Your Content. You grant us a limited license to host, process, and transmit Your Content only as needed to operate the Service. We do not use Your Content for advertising or sell it to third parties. Automated features (such as content generation assistance) produce drafts for your review; you are responsible for reviewing content before it is published.`,
  },
  {
    title: '6. Data Protection',
    body: `Our collection and use of personal information is described in our Privacy Policy at https://www.app.wehoware.ca/privacy-policy, which forms part of these Terms. You may request deletion of your data as described there.`,
  },
  {
    title: '7. Service Availability and Support',
    body: `We aim for high availability but do not warrant uninterrupted or error-free operation. Scheduled maintenance and third-party platform outages (including social media APIs) may affect the Service. Support is available at support@wehoware.com.`,
  },
  {
    title: '8. Fees and Termination',
    body: `Fees, if any, are as agreed in your organization's subscription or service agreement. Either party may terminate as provided in that agreement. We may suspend access for material breach of these Terms, unlawful use, or security risk. Upon termination, your right to access the Service ends and we handle your data per the Privacy Policy.`,
  },
  {
    title: '9. Disclaimers',
    body: `The Service is provided "as is" and "as available". To the maximum extent permitted by law, we disclaim all warranties, express or implied, including merchantability, fitness for a particular purpose, and non-infringement. We do not warrant the accuracy or performance of content or analytics retrieved from third-party platforms.`,
  },
  {
    title: '10. Limitation of Liability',
    body: `To the maximum extent permitted by law, we are not liable for indirect, incidental, special, consequential, or punitive damages, or for lost profits, revenues, data, or goodwill. Our aggregate liability arising out of the Service is limited to the amounts you paid us for the Service in the twelve months preceding the claim.`,
  },
  {
    title: '11. Changes to These Terms',
    body: `We may update these Terms from time to time. Material changes will be posted on this page with an updated "Last updated" date. Continued use of the Service after changes take effect constitutes acceptance.`,
  },
  {
    title: '12. Governing Law and Contact',
    body: `These Terms are governed by the laws applicable in the jurisdiction where Wehoware Technologies operates, without regard to conflict-of-law principles. Questions about these Terms: support@wehoware.com — Wehoware Technologies.`,
  },
];

export default function TermsOfServicePage() {
  return (
    <div className="mx-auto max-w-3xl px-4 md:px-6 pt-32 pb-16 md:pt-40 md:pb-24 text-slate-200">
      <h1 className="text-4xl font-bold tracking-tight mb-2">Terms of Service</h1>
      <p className="text-muted-foreground mb-12">Last updated: December 22, 2026</p>
      <div className="space-y-10">
        {sections.map((s) => (
          <section key={s.title}>
            <h2 className="text-xl font-semibold mb-3">{s.title}</h2>
            {s.body && (
              <p className="text-muted-foreground leading-relaxed">{s.body}</p>
            )}
            {s.list && (
              <ul className="list-disc pl-6 space-y-2 text-muted-foreground leading-relaxed">
                {s.list.map((item, i) => (
                  <li key={i}>{item}</li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
