/**
 * Email delivery from the outbox. Templates are bilingual; the recipient's
 * locale picks the language.
 */
import { Prisma, type PrismaClient } from '../../generated/prisma/client.js';
import { tenantIds, withTenant } from '../../lib/db.js';
import { logError, maskEmail } from '../../lib/log.js';
import { emailHtml } from './emailHtml.js';
import { appUrl } from '../../auth/authTokens.js';
import { config } from '../../config.js';

export interface Mail {
  to: string;
  subject: string;
  text: string;
  /** The branded HTML version of the same message. */
  html?: string;
  /** Extra headers, e.g. List-Unsubscribe on commercial email (services/marketing/casl.ts). */
  headers?: Record<string, string>;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

/**
 * Development / test transport: notes the send instead of sending. It never
 * prints the message: subjects and bodies carry names, children's names and
 * sign-in links (which would let a log reader into the account). A developer
 * on their own machine can opt in with MAIL_LOG_BODY=1; production never does.
 */
export class ConsoleMailer implements Mailer {
  sent: Mail[] = [];
  constructor(private readonly quiet = false) {}
  async send(mail: Mail) {
    this.sent.push(mail);
    if (this.quiet) return;
    const local = process.env.MAIL_LOG_BODY === '1' && process.env.NODE_ENV !== 'production';
    console.log(local ? `[mail] to=${mail.to} subject="${mail.subject}"\n${mail.text}\n` : `[mail] to=${maskEmail(mail.to)} (${mail.text.length} characters, contents not logged)`);
  }
}

type Params = Record<string, unknown>;
type Template = (p: Params) => { subject: string; text: string };

/**
 * The organization's own app address for links (`https://<subdomain>.…`): set from its subdomain when
 * the email is sent (deliverEmailTenant). PUBLIC_APP_URL is a template with {subdomain} in it, so
 * it is never put in an email as it is.
 */
const APP_URL_PARAM = '_appUrl';
const base = (p: Params) => String(p[APP_URL_PARAM] ?? config().PUBLIC_APP_URL.replace('{subdomain}.', '').replace('{subdomain}', ''));

const TEMPLATES: Record<string, { 'en-CA': Template; 'fr-CA': Template }> = {
  maintenance_scheduled: {
    'en-CA': (p) => ({ subject: `Planned maintenance: ${p.whenEn}`, text: `FlexcityHeadquarters has planned maintenance for ${p.whenEn}.\n\n${p.messageEn}\n\nEveryone in your organization will see a notice in the app the day before and while it lasts.\n${base(p)}/whats-new` }),
    'fr-CA': (p) => ({ subject: `Maintenance prévue : ${p.whenFr}`, text: `FlexcityHeadquarters a prévu une maintenance le ${p.whenFr}.\n\n${p.messageFr}\n\nToutes les personnes de votre organisation verront un avis dans l’application la veille et pendant la maintenance.\n${base(p)}/whats-new` }),
  },
  maintenance_soon: {
    'en-CA': (p) => ({ subject: `Maintenance tomorrow: ${p.whenEn}`, text: `A reminder: FlexcityHeadquarters maintenance is planned for ${p.whenEn}.\n\n${p.messageEn}\n${base(p)}/whats-new` }),
    'fr-CA': (p) => ({ subject: `Maintenance demain : ${p.whenFr}`, text: `Un rappel : une maintenance de FlexcityHeadquarters est prévue le ${p.whenFr}.\n\n${p.messageFr}\n${base(p)}/whats-new` }),
  },
  release_scheduled: {
    'en-CA': (p) => ({ subject: `Coming ${p.whenEn}: ${p.titleEn}`, text: `FlexcityHeadquarters will change some features for your organization on ${p.whenEn}.\n\n${p.summaryEn}\n\nWhat changes, and anything your organization chose itself that stays as it is:\n${base(p)}/whats-new` }),
    'fr-CA': (p) => ({ subject: `À venir le ${p.whenFr} : ${p.titleFr}`, text: `FlexcityHeadquarters modifiera certaines fonctions pour votre organisation le ${p.whenFr}.\n\n${p.summaryFr}\n\nCe qui change, et ce que votre organisation a choisi elle-même et qui reste tel quel :\n${base(p)}/whats-new` }),
  },
  injury_report_due: {
    'en-CA': (p) => ({ subject: `Injury report to ${p.board} due`, text: `An employee injury report to ${p.board} is due by ${p.due} and isn't recorded as filed yet.\n${base(p)}/manage/injuries` }),
    'fr-CA': (p) => ({ subject: `Déclaration de lésion à ${p.board} à remettre`, text: `Une déclaration de lésion professionnelle à ${p.board} doit être faite d’ici le ${p.due} et n’est pas encore inscrite comme envoyée.\n${base(p)}/manage/injuries` }),
  },
  vehicle_out_of_service: {
    'en-CA': (p) => ({ subject: `Vehicle ${p.unit} out of service`, text: `A pre-trip inspection found a major defect on unit ${p.unit}: ${p.reason}.\nIt's out of service until a repair is recorded:\n${base(p)}/manage/fleet` }),
    'fr-CA': (p) => ({ subject: `Véhicule ${p.unit} hors service`, text: `Une inspection avant départ a relevé une défectuosité majeure sur l’unité ${p.unit} : ${p.reason}.\nIl est hors service jusqu’à ce qu’une réparation soit consignée :\n${base(p)}/manage/fleet` }),
  },
  coverage_gap: {
    'en-CA': (p) => ({ subject: `Coverage gap: ${p.rule}`, text: `The schedule doesn't cover "${p.rule}" in the next two days (${p.count} gap${Number(p.count) === 1 ? '' : 's'}). Assign someone who holds the certificate:\n${base(p)}/manage/coverage` }),
    'fr-CA': (p) => ({ subject: `Couverture manquante : ${p.rule}`, text: `L’horaire ne couvre pas « ${p.rule} » dans les deux prochains jours (${p.count} période(s) non couverte(s)). Affectez une personne qui détient le certificat :\n${base(p)}/manage/coverage` }),
  },
  signup_confirmation: {
    'en-CA': (p) => ({
      subject: `${p.status === 'WAITLISTED' ? 'Waitlist' : 'Registration'} received: ${p.participant} in ${p.set}`,
      text: `Thanks for signing up with ${p.organization}.\n\nReference: ${p.reference}\nParticipant: ${p.participant}\nProgram: ${p.set} (${p.campaign})\nWhen: ${p.when}\nPrice: ${p.price}\n\n${p.status === 'WAITLISTED' ? "The program is full, so you're on the waitlist. We'll contact you if a spot opens; nothing is owed until then." : p.payment || 'We will contact you about payment.'}\n\nQuestions? Contact the facility and quote your reference.`,
    }),
    'fr-CA': (p) => ({
      subject: `${p.status === 'WAITLISTED' ? 'Liste d’attente' : 'Inscription'} reçue : ${p.participant}, ${p.set}`,
      text: `Merci de votre inscription auprès de ${p.organization}.\n\nRéférence : ${p.reference}\nParticipant : ${p.participant}\nProgramme : ${p.set} (${p.campaign})\nQuand : ${p.when}\nPrix : ${p.price}\n\n${p.status === 'WAITLISTED' ? 'Le programme est complet : vous êtes sur la liste d’attente. Nous vous contacterons si une place se libère; rien n’est dû d’ici là.' : p.payment || 'Nous communiquerons avec vous pour le paiement.'}\n\nDes questions? Communiquez avec l’installation en indiquant votre référence.`,
    }),
  },
  signup_already_registered: {
    'en-CA': (p) => ({
      subject: `Already registered: ${p.participant} in ${p.set}`,
      text: `Someone (probably you) just tried to sign ${p.participant} up for ${p.set} (${p.campaign}) with ${p.organization}, using this email address.\n\n${p.participant} is already registered for this program, so nothing new was added and nothing more is owed. Your original confirmation and its reference still apply.\n\nIf this wasn't you, or something looks wrong, contact the facility.`,
    }),
    'fr-CA': (p) => ({
      subject: `Inscription existante : ${p.participant}, ${p.set}`,
      text: `Quelqu’un (probablement vous) vient d’essayer d’inscrire ${p.participant} à ${p.set} (${p.campaign}) auprès de ${p.organization} avec cette adresse courriel.\n\n${p.participant} a déjà une inscription à ce programme : rien n’a été ajouté et rien de plus n’est dû. Votre confirmation d’origine et sa référence restent valables.\n\nSi ce n’était pas vous, ou si quelque chose semble incorrect, communiquez avec l’installation.`,
    }),
  },
  signup_guardian_request: {
    'en-CA': (p) => ({
      subject: `Someone asked to be added as a guardian: ${p.participant} in ${p.set}`,
      text: `${p.requester} signed ${p.participant} up for ${p.set} with ${p.organization}, using an email address that isn't on your family's file. ${p.participant} is already registered, so nothing new was added.\n\nThey gave this email address and phone number: ${p.requesterEmail}, ${p.requesterPhone}. Only add them if you recognise both: a name can be typed by anyone.\n\nIf ${p.requester} is a parent or guardian, you can add them to your family. If you don't know them, say no; member services will also see the request.\n\n${p.link}\n\nThis link works once, for ${p.days} days. If you have concerns about this request, contact the facility.`,
    }),
    'fr-CA': (p) => ({
      subject: `Une personne demande d’être ajoutée comme tuteur : ${p.participant}, ${p.set}`,
      text: `${p.requester} a inscrit ${p.participant} à ${p.set} auprès de ${p.organization} avec une adresse courriel qui ne figure pas au dossier de votre famille. ${p.participant} est déjà inscrit : rien n’a été ajouté.\n\nCette personne a donné cette adresse courriel et ce numéro de téléphone : ${p.requesterEmail}, ${p.requesterPhone}. Ne l’ajoutez que si vous reconnaissez les deux : n’importe qui peut taper un nom.\n\nSi ${p.requester} est un parent ou un tuteur, vous pouvez l’ajouter à votre famille. Si vous ne connaissez pas cette personne, refusez; le service aux membres verra aussi la demande.\n\n${p.link}\n\nCe lien fonctionne une seule fois, pendant ${p.days} jours. Si cette demande vous inquiète, communiquez avec l’installation.`,
    }),
  },
  // The child's registration after the decision. already: they had one before it. owed: the price, when still to pay. reference: empty for one made at the desk.
  signup_guardian_approved: {
    'en-CA': (p) => ({
      subject: `You’ve been added as a guardian: ${p.participant}`,
      text: `You're now on file with ${p.organization} as a guardian of ${p.participant}, ${p.status === 'WAITLISTED' ? `on the waitlist for ${p.set}.` : `registered in ${p.set}.`}${p.reference ? ` Reference: ${p.reference}.` : ''}${p.already ? ` ${p.participant} was already ${p.status === 'WAITLISTED' ? 'on it' : 'registered'}, so there is no second registration.` : ''} ${p.status === 'WAITLISTED' ? "We'll contact you if a spot opens; nothing is owed until then." : p.owed ? `Still to pay: ${p.owed}. The payment details in your first email apply.` : 'Nothing more is owed.'}\n\nQuestions? Contact the facility.`,
    }),
    'fr-CA': (p) => ({
      subject: `Vous avez été ajouté comme tuteur : ${p.participant}`,
      text: `Vous figurez maintenant au dossier de ${p.organization} comme tuteur de ${p.participant}, ${p.status === 'WAITLISTED' ? `sur la liste d’attente de ${p.set}.` : `inscrit à ${p.set}.`}${p.reference ? ` Référence : ${p.reference}.` : ''}${p.already ? ` ${p.participant} ${p.status === 'WAITLISTED' ? 'y était déjà' : 'était déjà inscrit'} : il n’y a pas de deuxième inscription.` : ''} ${p.status === 'WAITLISTED' ? 'Nous communiquerons avec vous si une place se libère; rien n’est dû d’ici là.' : p.owed ? `À payer : ${p.owed}. Les modalités de paiement de votre premier courriel s’appliquent.` : 'Rien de plus n’est dû.'}\n\nDes questions? Communiquez avec l’installation.`,
    }),
  },
  booking_received: {
    'en-CA': (p) => ({ subject: `Booking request received: ${p.service}`, text: `We received your request for ${p.service} on ${p.when}.\nReference: ${p.reference}\n\nThis is a request, not a confirmation. Staff will confirm or contact you shortly.` }),
    'fr-CA': (p) => ({ subject: `Demande de réservation reçue : ${p.service}`, text: `Nous avons reçu votre demande pour ${p.service} le ${p.when}.\nRéférence : ${p.reference}\n\nIl s’agit d’une demande, pas d’une confirmation. Le personnel la confirmera ou communiquera avec vous sous peu.` }),
  },
  // decision: CONFIRMED, DECLINED or CANCELLED (a confirmed booking the facility had to cancel). Older rows have only `confirmed`.
  booking_decided: {
    'en-CA': (p) => p.decision === 'CANCELLED'
      ? { subject: `Booking cancelled: ${p.service}`, text: `We're sorry: we've had to cancel your booking for ${p.service} on ${p.when}.\nReference: ${p.reference}${p.note ? `\n\n${p.note}` : ''}` }
      : { subject: `Booking ${p.confirmed ? 'confirmed' : 'not available'}: ${p.service}`, text: `${p.confirmed ? `Your booking for ${p.service} on ${p.when} is confirmed.` : `Sorry, we can't book ${p.service} on ${p.when}.`}\nReference: ${p.reference}${p.note ? `\n\n${p.note}` : ''}` },
    'fr-CA': (p) => p.decision === 'CANCELLED'
      ? { subject: `Réservation annulée : ${p.service}`, text: `Désolés : nous avons dû annuler votre réservation pour ${p.service} le ${p.when}.\nRéférence : ${p.reference}${p.note ? `\n\n${p.note}` : ''}` }
      : { subject: `Réservation ${p.confirmed ? 'confirmée' : 'non disponible'} : ${p.service}`, text: `${p.confirmed ? `Votre réservation pour ${p.service} le ${p.when} est confirmée.` : `Désolés, nous ne pouvons pas réserver ${p.service} le ${p.when}.`}\nRéférence : ${p.reference}${p.note ? `\n\n${p.note}` : ''}` },
  },
  bank_changed: {
    'en-CA': (p) => ({ subject: 'Your direct deposit details were changed', text: `New banking details ending in ${p.last4} were added for your pay. They'll be used once payroll verifies them.\n\nIf you didn't make this change, tell your payroll or HR office right away.` }),
    'fr-CA': (p) => ({ subject: 'Vos renseignements de dépôt direct ont été modifiés', text: `De nouveaux renseignements bancaires se terminant par ${p.last4} ont été ajoutés pour votre paie. Ils seront utilisés une fois vérifiés par la paie.\n\nSi vous n’avez pas fait ce changement, avisez immédiatement la paie ou les RH.` }),
  },
  bank_active: {
    'en-CA': (p) => ({ subject: 'Direct deposit set up', text: `Your pay will now be deposited to the account ending in ${p.last4}.\n\nIf you didn't ask for this, tell your payroll or HR office right away.` }),
    'fr-CA': (p) => ({ subject: 'Dépôt direct en place', text: `Votre paie sera maintenant déposée dans le compte se terminant par ${p.last4}.\n\nSi vous n’avez pas demandé ce changement, avisez immédiatement la paie ou les RH.` }),
  },
  bank_rejected: {
    'en-CA': (p) => ({ subject: 'Direct deposit details not accepted', text: `Payroll couldn't verify the account ending in ${p.last4}. Your pay continues to go where it did before. Check the details in the app or contact payroll:\n${base(p)}/pay` }),
    'fr-CA': (p) => ({ subject: 'Renseignements de dépôt direct refusés', text: `La paie n’a pas pu vérifier le compte se terminant par ${p.last4}. Votre paie continue d’être versée comme avant. Vérifiez les renseignements dans l’application ou communiquez avec la paie :\n${base(p)}/pay` }),
  },
  pay_statement_ready: {
    'en-CA': (p) => ({ subject: `Your pay statement for ${p.payDate}`, text: `Your pay statement for ${p.payDate} is ready in the app:\n${base(p)}/pay` }),
    'fr-CA': (p) => ({ subject: `Votre relevé de paie du ${p.payDate}`, text: `Votre relevé de paie du ${p.payDate} est prêt dans l’application :\n${base(p)}/pay` }),
  },
  report_ready: {
    'en-CA': (p) => ({ subject: `Report: ${p.name} (${p.from} to ${p.to})`, text: `${p.name}, ${p.from} to ${p.to}: ${p.count} row(s).\n\n${p.preview}\n\nOpen the full report and download it as a spreadsheet:\n${base(p)}/manage/reports` }),
    'fr-CA': (p) => ({ subject: `Rapport : ${p.name} (du ${p.from} au ${p.to})`, text: `${p.name}, du ${p.from} au ${p.to} : ${p.count} ligne(s).\n\n${p.preview}\n\nOuvrez le rapport complet et téléchargez-le en tableur :\n${base(p)}/manage/reports` }),
  },
  callout_offer: {
    'en-CA': (p) => ({
      subject: `Call-out: can you work? Answer within ${p.minutes} minutes`,
      text: `${p.reason} at ${p.facility}. You're next in line for this overtime. Answer in the app within ${p.minutes} minutes, or it goes to the next person:\n${base(p)}/call-outs`,
    }),
    'fr-CA': (p) => ({
      subject: `Rappel au travail : êtes-vous disponible? Répondez d’ici ${p.minutes} minutes`,
      text: `${p.reason} à ${p.facility}. Vous êtes la prochaine personne sur la liste pour ces heures supplémentaires. Répondez dans l’application d’ici ${p.minutes} minutes, sinon l’offre passe à la personne suivante :\n${base(p)}/call-outs`,
    }),
  },
  lonework_escalated: {
    'en-CA': (p) => ({
      subject: `URGENT: ${p.name} hasn't checked in while working alone`,
      text: `${p.name} missed a check-in at ${p.location} and still hasn't answered. Call them now, and send someone if you can't reach them.\n${base(p)}/manage/lone-work`,
    }),
    'fr-CA': (p) => ({
      subject: `URGENT : aucune vérification de ${p.name} (travail seul)`,
      text: `${p.name} a manqué une vérification à ${p.location} et ne répond toujours pas. Appelez cette personne maintenant et envoyez quelqu’un si vous ne la joignez pas.\n${base(p)}/manage/lone-work`,
    }),
  },
  lonework_help: {
    'en-CA': (p) => ({
      subject: `URGENT: ${p.name} asked for help while working alone`,
      text: `${p.name} pressed "I need help" at ${p.location}.${p.note ? ` Note: ${p.note}` : ''} Respond now; call 911 if anyone may be hurt.\n${base(p)}/manage/lone-work`,
    }),
    'fr-CA': (p) => ({
      subject: `URGENT : ${p.name} demande de l’aide (travail seul)`,
      text: `${p.name} a appuyé sur « J’ai besoin d’aide » à ${p.location}.${p.note ? ` Note : ${p.note}` : ''} Intervenez maintenant; composez le 911 si quelqu’un pourrait être blessé.\n${base(p)}/manage/lone-work`,
    }),
  },
  data_export_ready: {
    'en-CA': (p) => ({
      subject: `Download ${p.organization}'s data from FlexcityHeadquarters`,
      text: `${p.organization}'s FlexcityHeadquarters account is closed. Administrators can still sign in, only to download a complete export of your data (staff records, schedules, time, payroll, incidents, documents), until ${p.until}. After that date it is deleted.\n${p.url}`,
    }),
    'fr-CA': (p) => ({
      subject: `Téléchargez les données de ${p.organization} dans FlexcityHeadquarters`,
      text: `Le compte FlexcityHeadquarters de ${p.organization} est fermé. Les administrateurs peuvent encore se connecter, seulement pour télécharger une exportation complète de vos données (dossiers du personnel, horaires, temps, paie, incidents, documents), jusqu’au ${p.until}. Après cette date, elles sont supprimées.\n${p.url}`,
    }),
  },
  webhook_disabled: {
    'en-CA': (p) => ({
      subject: 'A webhook was turned off after repeated failures',
      text: `FlexcityHeadquarters couldn't deliver events to ${p.host} (${p.failures} tries in a row failed), so the webhook was turned off. Check the receiving system, then turn it back on in Settings › Integrations. Missed events can be sent again from the deliveries list.\n${base(p)}/manage/settings?tab=integrations`,
    }),
    'fr-CA': (p) => ({
      subject: 'Un webhook a été désactivé après des échecs répétés',
      text: `FlexcityHeadquarters n’a pas pu livrer d’événements à ${p.host} (${p.failures} essais de suite ont échoué); le webhook a donc été désactivé. Vérifiez le système qui les reçoit, puis réactivez-le dans Paramètres › Intégrations. Les événements manqués peuvent être renvoyés depuis la liste des livraisons.\n${base(p)}/manage/settings?tab=integrations`,
    }),
  },
  sso_changed: {
    'en-CA': () => ({
      subject: 'Single sign-on settings were changed',
      text: `Someone changed how your organization signs in to FlexcityHeadquarters (single sign-on). If this wasn't planned, review it now in Settings and check the audit log.`,
    }),
    'fr-CA': () => ({
      subject: 'Les paramètres d’authentification unique ont été modifiés',
      text: `Quelqu’un a modifié la façon dont votre organisation se connecte à FlexcityHeadquarters (authentification unique). Si ce n’était pas prévu, vérifiez-le maintenant dans les paramètres et consultez le journal d’audit.`,
    }),
  },
  email_change_confirm: {
    'en-CA': (p) => ({
      subject: 'Confirm your new FlexcityHeadquarters sign-in email',
      text: `${p.organization} asked to change the email you sign in with to this address. Use this link within 24 hours to confirm it:\n${p.url}\n\nUntil you do, your old address stays your sign-in. If you didn’t expect this, ignore this email.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Confirmez votre nouveau courriel de connexion FlexcityHeadquarters',
      text: `${p.organization} a demandé que vous vous connectiez désormais avec cette adresse. Utilisez ce lien dans les 24 heures pour la confirmer :\n${p.url}\n\nD’ici là, votre ancienne adresse reste votre courriel de connexion. Si vous ne vous y attendiez pas, ignorez ce courriel.`,
    }),
  },
  email_change_requested: {
    'en-CA': (p) => ({
      subject: 'A change to your FlexcityHeadquarters sign-in email was requested',
      text: `Your organization asked to change the email you sign in with to ${p.newEmail}. It changes only once that address confirms it. If you didn’t expect this, contact your HR department right away.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Une modification de votre courriel de connexion FlexcityHeadquarters a été demandée',
      text: `Votre organisation a demandé de remplacer votre courriel de connexion par ${p.newEmail}. Le changement ne se fera qu’une fois cette adresse confirmée. Si vous ne vous y attendiez pas, communiquez sans tarder avec vos RH.`,
    }),
  },
  password_changed_alert: {
    'en-CA': () => ({
      subject: 'Your FlexcityHeadquarters password was changed',
      text: `The password for your FlexcityHeadquarters account was just changed, and every other device was signed out. If this wasn’t you, use “Forgot password” on the sign-in page right away and tell your HR department.`,
    }),
    'fr-CA': () => ({
      subject: 'Votre mot de passe FlexcityHeadquarters a été modifié',
      text: `Le mot de passe de votre compte FlexcityHeadquarters vient d’être modifié et tous vos autres appareils ont été déconnectés. Si ce n’était pas vous, utilisez sans tarder « Mot de passe oublié » sur la page de connexion et avisez vos RH.`,
    }),
  },
  passkey_reset: {
    'en-CA': (p) => ({
      subject: 'Set up a new passkey for your FlexcityHeadquarters account',
      text: `Someone at ${p.organization} sent you this because you lost your passkey. Sign in to FlexcityHeadquarters as usual, then open this link: it removes your old passkeys so you can set up a new one on this device.\n\n${p.link}\n\nThe link works once, for ${p.minutes} minutes. If you didn't ask for this, don't open it, and tell your HR department.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Configurez une nouvelle clé d’accès pour votre compte FlexcityHeadquarters',
      text: `Quelqu’un chez ${p.organization} vous envoie ce lien parce que vous avez perdu votre clé d’accès. Connectez-vous à FlexcityHeadquarters comme d’habitude, puis ouvrez ce lien : il supprime vos anciennes clés d’accès pour que vous puissiez en configurer une nouvelle sur cet appareil.\n\n${p.link}\n\nLe lien fonctionne une seule fois, pendant ${p.minutes} minutes. Si vous n’avez rien demandé, ne l’ouvrez pas et avisez votre service des RH.`,
    }),
  },
  passkey_added: {
    'en-CA': (p) => ({
      subject: 'A passkey was added to your FlexcityHeadquarters account',
      text: `A passkey (“${p.name}”) was added to your FlexcityHeadquarters account. It lets that device sign in without your password. If this wasn’t you, remove it under Profile › Passkeys, change your password and tell your HR department right away.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Une clé d’accès a été ajoutée à votre compte FlexcityHeadquarters',
      text: `Une clé d’accès (« ${p.name} ») a été ajoutée à votre compte FlexcityHeadquarters. Elle permet à cet appareil de se connecter sans votre mot de passe. Si ce n’était pas vous, retirez-la dans Profil › Clés d’accès, changez votre mot de passe et avisez vos RH sans tarder.`,
    }),
  },
  passkey_removed: {
    'en-CA': (p) => ({
      subject: 'A passkey was removed from your FlexcityHeadquarters account',
      text: `A passkey (“${p.name}”) was removed from your FlexcityHeadquarters account, and every other device was signed out. If this wasn’t you, change your password and tell your HR department right away.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Une clé d’accès a été retirée de votre compte FlexcityHeadquarters',
      text: `Une clé d’accès (« ${p.name} ») a été retirée de votre compte FlexcityHeadquarters et tous vos autres appareils ont été déconnectés. Si ce n’était pas vous, changez votre mot de passe et avisez vos RH sans tarder.`,
    }),
  },
  // An administrator who has, or had, a single sign-on link from before the linking rule lost every passkey
  // (services/auth/ssoLinkPasskeys.ts). They are signed out, so this says how to get back in.
  sso_passkeys_removed: {
    'en-CA': () => ({
      subject: 'Your passkeys were removed: set up a new one',
      text: `Your FlexcityHeadquarters account was linked to your organization’s single sign-on before a safer rule. That link no longer works. To be safe, all your passkeys were removed, however they were added, and you were signed out everywhere.\n\nTo get back in, sign in with your email and password (if you don’t know your password, use “Forgot your password?” on the sign-in page). You’ll be asked to set up a new passkey. If your organization still uses single sign-on, then link your directory account again under Settings › Single sign-on.\n\nIf you never set up a passkey, tell your HR department right away.`,
    }),
    'fr-CA': () => ({
      subject: 'Vos clés d’accès ont été retirées : configurez-en une nouvelle',
      text: `Votre compte FlexcityHeadquarters avait été lié à l’authentification unique de votre organisation avant une règle plus sûre. Ce lien ne fonctionne plus. Par prudence, toutes vos clés d’accès ont été retirées, peu importe comment elles avaient été ajoutées, et vous avez été déconnecté partout.\n\nPour revenir, connectez-vous avec votre courriel et votre mot de passe (si vous ne le connaissez pas, utilisez « Mot de passe oublié? » à la page de connexion). On vous demandera de configurer une nouvelle clé d’accès. Si votre organisation utilise encore l’authentification unique, reliez ensuite votre compte d’annuaire dans Paramètres › Authentification unique.\n\nSi vous n’avez jamais configuré de clé d’accès, avisez vos RH sans tarder.`,
    }),
  },
  // The same for a custom-role administrator, whose next single sign-on links the account again.
  sso_passkeys_removed_relink: {
    'en-CA': () => ({
      subject: 'Your passkeys were removed: set up a new one',
      text: `Your FlexcityHeadquarters account was linked to your organization’s single sign-on before a safer rule. That link no longer works. To be safe, all your passkeys were removed, however they were added, and you were signed out everywhere.\n\nTo get back in, use single sign-on as usual: it links your account again. If single sign-on is turned off, sign in with your email and password instead (if you don’t know your password, use “Forgot your password?” on the sign-in page). Then set up a new passkey when you’re asked, or under Profile › Passkeys.\n\nIf you never set up a passkey, tell your HR department right away.`,
    }),
    'fr-CA': () => ({
      subject: 'Vos clés d’accès ont été retirées : configurez-en une nouvelle',
      text: `Votre compte FlexcityHeadquarters avait été lié à l’authentification unique de votre organisation avant une règle plus sûre. Ce lien ne fonctionne plus. Par prudence, toutes vos clés d’accès ont été retirées, peu importe comment elles avaient été ajoutées, et vous avez été déconnecté partout.\n\nPour revenir, utilisez l’authentification unique comme d’habitude : elle relie de nouveau votre compte. Si l’authentification unique est désactivée, connectez-vous plutôt avec votre courriel et votre mot de passe (si vous ne le connaissez pas, utilisez « Mot de passe oublié? » à la page de connexion). Configurez ensuite une nouvelle clé d’accès quand on vous le demande, ou dans Profil › Clés d’accès.\n\nSi vous n’avez jamais configuré de clé d’accès, avisez vos RH sans tarder.`,
    }),
  },
  // The same for someone who already linked again under the rule: that link stays.
  sso_passkeys_removed_link_kept: {
    'en-CA': () => ({
      subject: 'Your passkeys were removed: set up a new one',
      text: `Your FlexcityHeadquarters account was linked to your organization’s single sign-on before a safer rule. To be safe, all your passkeys were removed, however they were added, and you were signed out everywhere. Your single sign-on link stays as it is: you don’t need to link your account again.\n\nTo get back in, use single sign-on as usual. If single sign-on is turned off, sign in with your email and password instead (if you don’t know your password, use “Forgot your password?” on the sign-in page). Then set up a new passkey when you’re asked, or under Profile › Passkeys.\n\nIf you never set up a passkey, tell your HR department right away.`,
    }),
    'fr-CA': () => ({
      subject: 'Vos clés d’accès ont été retirées : configurez-en une nouvelle',
      text: `Votre compte FlexcityHeadquarters avait été lié à l’authentification unique de votre organisation avant une règle plus sûre. Par prudence, toutes vos clés d’accès ont été retirées, peu importe comment elles avaient été ajoutées, et vous avez été déconnecté partout. Votre lien à l’authentification unique reste tel quel : vous n’avez pas à relier votre compte de nouveau.\n\nPour revenir, utilisez l’authentification unique comme d’habitude. Si elle est désactivée, connectez-vous plutôt avec votre courriel et votre mot de passe (si vous ne le connaissez pas, utilisez « Mot de passe oublié? » à la page de connexion). Configurez ensuite une nouvelle clé d’accès quand on vous le demande, ou dans Profil › Clés d’accès.\n\nSi vous n’avez jamais configuré de clé d’accès, avisez vos RH sans tarder.`,
    }),
  },
  approval_by_support: {
    'en-CA': () => ({
      subject: 'FlexcityHeadquarters support approved a change to your organization',
      text: `Someone in your organization asked for a change that needs two people, and nobody else there could approve it. FlexcityHeadquarters support approved it, with the support access your organization allows. Sign in and open Profile › Approvals by two people to see what changed and who asked. If you don't recognize it, turn support access off in Settings and speak with the person who asked.\n\nName a second approver, or a second HR administrator, so your organization can approve its own changes.`,
    }),
    'fr-CA': () => ({
      subject: 'Le soutien de FlexcityHeadquarters a approuvé un changement pour votre organisation',
      text: `Quelqu’un de votre organisation a demandé un changement qui exige deux personnes, et personne d’autre ne pouvait l’approuver. Le soutien de FlexcityHeadquarters l’a approuvé, avec l’accès que votre organisation lui permet. Connectez-vous et ouvrez Profil › Approbations à deux pour voir ce qui a changé et qui l’a demandé. Si vous ne le reconnaissez pas, retirez l’accès du soutien dans les Paramètres et parlez-en à la personne qui l’a demandé.\n\nNommez un deuxième approbateur ou un deuxième administrateur RH pour que votre organisation approuve elle-même ses changements.`,
    }),
  },
  approval_requested: {
    'en-CA': () => ({
      subject: 'A change in FlexcityHeadquarters needs your approval',
      text: `Someone asked for a change to your whole organization in FlexcityHeadquarters. It happens only if a second person approves it, and you can be that person. Sign in and open Profile › Approvals by two people to see what it is. If you don't recognize it, decline it and speak with the person who asked.`,
    }),
    'fr-CA': () => ({
      subject: 'Un changement dans FlexcityHeadquarters attend votre approbation',
      text: `Quelqu’un a demandé un changement pour toute votre organisation dans FlexcityHeadquarters. Il se fait seulement si une deuxième personne l’approuve, et vous pouvez être cette personne. Connectez-vous et ouvrez Profil › Approbations à deux pour voir de quoi il s’agit. Si vous ne le reconnaissez pas, refusez-le et parlez-en à la personne qui l’a demandé.`,
    }),
  },
  data_exported: {
    'en-CA': (p) => ({
      subject: 'Your organization’s data was downloaded',
      text: `${p.name} downloaded your organization’s full data export from FlexcityHeadquarters. It includes social insurance numbers, bank details and HR documents. If this wasn’t expected, review the audit log in Settings right away.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Les données de votre organisation ont été téléchargées',
      text: `${p.name} a téléchargé l’exportation complète des données de votre organisation dans FlexcityHeadquarters. Elle comprend les numéros d’assurance sociale, les coordonnées bancaires et les documents RH. Si ce n’était pas prévu, consultez sans tarder le journal d’audit dans les paramètres.`,
    }),
  },
  email_changed: {
    'en-CA': (p) => ({
      subject: 'Your FlexcityHeadquarters sign-in email was changed',
      text: `Your organization changed the email you sign in with to ${p.newEmail}, and signed you out everywhere. If you didn't expect this, contact your HR department right away.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Votre courriel de connexion FlexcityHeadquarters a été modifié',
      text: `Votre organisation a remplacé le courriel avec lequel vous vous connectez par ${p.newEmail} et a fermé toutes vos sessions. Si vous ne vous y attendiez pas, communiquez sans tarder avec vos RH.`,
    }),
  },
  password_reset: {
    'en-CA': (p) => ({
      subject: 'Reset your FlexcityHeadquarters password',
      text: `Use this link within 1 hour to choose a new password:\n${p.url}\n\nIf you didn't ask for this, you can ignore this email.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Réinitialisez votre mot de passe FlexcityHeadquarters',
      text: `Utilisez ce lien dans l’heure qui suit pour choisir un nouveau mot de passe :\n${p.url}\n\nSi vous n’avez rien demandé, ignorez ce courriel.`,
    }),
  },
  /**
   * Sent once when an account locks after repeated wrong passwords (auth/bruteForce.ts). The sign-in
   * page itself never says an account is locked, so this is how the person finds out.
   */
  account_locked: {
    'en-CA': (p) => ({
      subject: 'Sign-in to your FlexcityHeadquarters account was paused',
      text: `Hello ${p.name},\n\nAfter several wrong passwords, signing in to ${p.organization} with your email was paused at ${p.at} until ${p.until}.\n\nIf this was you, wait until then, or reset your password now to sign in right away:\n${p.url}\n\nIf this wasn't you, someone may be trying to guess your password. Reset your password now, and tell your HR team. Your account is safe: nobody signed in.`,
    }),
    'fr-CA': (p) => ({
      subject: 'La connexion à votre compte FlexcityHeadquarters a été suspendue',
      text: `Bonjour ${p.name},\n\nAprès plusieurs mots de passe erronés, la connexion à ${p.organization} avec votre courriel a été suspendue le ${p.at} jusqu’au ${p.until}.\n\nSi c’était vous, attendez jusque-là, ou réinitialisez votre mot de passe maintenant pour vous connecter tout de suite :\n${p.url}\n\nSi ce n’était pas vous, quelqu’un essaie peut-être de deviner votre mot de passe. Réinitialisez-le maintenant et avisez votre équipe RH. Votre compte est en sécurité : personne ne s’y est connecté.`,
    }),
  },
  /**
   * A sign-in code (second factor, routes/mfaCodes.ts): transactional, sent at once. The code is in
   * the params only until the email is sent; then they're cleared, like every outbox message.
   */
  mfa_code: {
    'en-CA': (p) => ({
      subject: 'Your FlexcityHeadquarters sign-in code',
      text: `Hello ${p.name},\n\nThis code is for ${p.name}, to finish signing in to ${p.organization} on FlexcityHeadquarters:\n\n${p.code}\n\nIt expires in 10 minutes and works once. Nobody from FlexcityHeadquarters or your organization will ask you for it.\n\nIf this wasn't you, someone knows your password: change it now (choose "Forgot your password?" on the sign-in page) and tell your HR team.`,
    }),
    'fr-CA': (p) => ({
      subject: 'Votre code de connexion FlexcityHeadquarters',
      text: `Bonjour ${p.name},\n\nCe code est destiné à ${p.name}, pour terminer la connexion à ${p.organization} sur FlexcityHeadquarters :\n\n${p.code}\n\nIl expire dans 10 minutes et ne sert qu’une fois. Personne de FlexcityHeadquarters ni de votre organisation ne vous le demandera.\n\nSi ce n’était pas vous, quelqu’un connaît votre mot de passe : changez-le maintenant (choisissez « Mot de passe oublié? » sur la page de connexion) et avisez votre équipe RH.`,
    }),
  },
  invite: {
    'en-CA': (p) => ({
      subject: `You're invited to ${p.organization} on FlexcityHeadquarters`,
      text: `Set your password to get started (link valid 7 days):\n${p.url}`,
    }),
    'fr-CA': (p) => ({
      subject: `Invitation à rejoindre ${p.organization} sur FlexcityHeadquarters`,
      text: `Choisissez votre mot de passe pour commencer (lien valide 7 jours) :\n${p.url}`,
    }),
  },
  shift_assigned: {
    'en-CA': (p) => ({ subject: 'A shift was added to your schedule', text: `See your schedule: ${base(p)}/schedule` }),
    'fr-CA': (p) => ({ subject: 'Un quart a été ajouté à votre horaire', text: `Consultez votre horaire : ${base(p)}/schedule` }),
  },
  claim_needs_approval: {
    'en-CA': (p) => ({
      subject: 'A shift claim needs your approval',
      text: `A claim would add ${p.overtimeHours} h of overtime. Review it: ${base(p)}/manage/approvals`,
    }),
    'fr-CA': (p) => ({
      subject: 'Une demande de quart attend votre approbation',
      text: `Cette demande ajouterait ${p.overtimeHours} h supplémentaires. À examiner : ${base(p)}/manage/approvals`,
    }),
  },
  time_off_decided: {
    'en-CA': (p) => ({
      subject: `Your time-off request was ${p.status === 'APPROVED' ? 'approved' : 'declined'}`,
      text: `Details: ${base(p)}/time-off`,
    }),
    'fr-CA': (p) => ({
      subject: `Votre demande de congé a été ${p.status === 'APPROVED' ? 'approuvée' : 'refusée'}`,
      text: `Détails : ${base(p)}/time-off`,
    }),
  },
  cert_expiring: {
    'en-CA': (p) => ({
      subject: `${p.certification} expires in ${p.days} days`,
      text: `Renew it before ${p.expiryDate} to stay eligible for shifts. ${base(p)}/profile`,
    }),
    'fr-CA': (p) => ({
      subject: `${p.certification} expire dans ${p.days} jours`,
      text: `Renouvelez-la avant le ${p.expiryDate} pour rester admissible aux quarts. ${base(p)}/profile`,
    }),
  },
  invoice: {
    'en-CA': (p) => ({
      subject: `Invoice ${p.number} from ${p.from}: ${p.total}`,
      text: `Hello ${p.organization},\n\nInvoice ${p.number} for ${p.period} is ${p.total}, due ${p.dueDate}.\n\n${p.padAccount ? `Under your pre-authorized debit agreement, ${p.total} will be debited from account ${p.padAccount} on or after ${p.dueDate}. Nothing else to do.` : p.remittance}${p.contact ? `\n\nQuestions about this invoice: ${p.contact}` : ''}`,
    }),
    'fr-CA': (p) => ({
      subject: `Facture ${p.number} de ${p.from} : ${p.total}`,
      text: `Bonjour ${p.organization},\n\nLa facture ${p.number} pour la période ${p.period} s’élève à ${p.total}, payable au plus tard le ${p.dueDate}.\n\n${p.padAccount ? `Selon votre entente de débit préautorisé, ${p.total} sera prélevé sur le compte ${p.padAccount} à compter du ${p.dueDate}. Vous n’avez rien d’autre à faire.` : p.remittance}${p.contact ? `\n\nQuestions sur cette facture : ${p.contact}` : ''}`,
    }),
  },
  /**
   * Transactional (CASL s. 6(6)(c): information about an ongoing subscription), sent to the billing
   * contact 30 days before a committed term ends (services/billing/renewal.ts). It states what
   * happens at renewal, at what price, and how and by when to cancel. Not marketing: no unsubscribe.
   */
  renewal_reminder: {
    'en-CA': (p) => ({
      subject: `Your FlexcityHeadquarters term ends on ${p.termEnd}`,
      text: `Hello ${p.organization},\n\nYour ${p.termLength} term ends on ${p.termEnd}. Unless you tell us otherwise, it then renews automatically month to month at the same rates without the ${p.discount}% commitment discount: about ${p.monthly} a month before tax (plus staff beyond your allowance, billed monthly).\n\nTo sign a new term (and keep a commitment discount), or to cancel, ${p.contact ? `write to ${p.contact}` : 'reply to this email'} before ${p.termEnd}. Cancelling stops invoicing after the period already billed; you can download your data before the account closes.\n\nYour billing details:\n${p.url}`,
    }),
    'fr-CA': (p) => ({
      subject: `Votre engagement FlexcityHeadquarters se termine le ${p.termEnd}`,
      text: `Bonjour ${p.organization},\n\nVotre engagement de ${p.termLength} se termine le ${p.termEnd}. Sauf avis contraire de votre part, il se renouvelle ensuite automatiquement au mois, aux mêmes tarifs, sans le rabais d’engagement de ${p.discount} % : environ ${p.monthly} par mois avant taxes (plus le personnel au-delà de votre allocation de personnel, facturé au mois).\n\nPour signer un nouvel engagement (et conserver un rabais d’engagement) ou pour résilier, ${p.contact ? `écrivez à ${p.contact}` : 'répondez à ce courriel'} avant le ${p.termEnd}. La résiliation met fin à la facturation après la période déjà facturée; vous pouvez télécharger vos données avant la fermeture du compte.\n\nVos renseignements de facturation :\n${p.url}`,
    }),
  },
  pad_confirmation: {
    'en-CA': (p) => ({
      subject: `Pre-authorized debit agreement confirmed: ${p.payee}`,
      text: `This confirms the business pre-authorized debit agreement between ${p.payor} and ${p.payee}, authorized on ${p.date} by ${p.signer}.\n\nAccount: ${p.account}\n\n${p.terms}\n\nKeep this email for your records. To change or cancel the agreement: ${p.contact || 'reply to this email'}.`,
    }),
    'fr-CA': (p) => ({
      subject: `Entente de débit préautorisé confirmée : ${p.payee}`,
      text: `Ceci confirme l’entente de débit préautorisé d’entreprise entre ${p.payor} et ${p.payee}, autorisée le ${p.date} par ${p.signer}.\n\nCompte : ${p.account}\n\n${p.terms}\n\nConservez ce courriel dans vos dossiers. Pour modifier ou annuler l’entente : ${p.contact || 'répondez à ce courriel'}.`,
    }),
  },
};

/** `orgUrl`: the organization's app address (appUrl(subdomain, '')), for the links in the message. */
export function renderEmail(template: string, locale: string, params: Params, orgUrl?: string): { subject: string; text: string } {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`Unknown email template: ${template}`);
  const m = (locale.startsWith('fr') ? t['fr-CA'] : t['en-CA'])(orgUrl ? { ...params, [APP_URL_PARAM]: orgUrl } : params);
  return { subject: m.subject, text: `${m.text}\n\n${transactionalFooter(template, locale)}` };
}

/**
 * Every template above is transactional (CASL s. 6(6): account, safety, payroll, billing, booking and
 * registration messages), so none carries an unsubscribe link; FH commercial email goes through
 * services/marketing/casl.ts instead. Each one still names the sender, and staff messages say where
 * the choice of emails is made.
 */
const STAFF_NOTIFICATIONS = new Set(['injury_report_due', 'vehicle_out_of_service', 'coverage_gap', 'bank_changed', 'bank_active', 'bank_rejected', 'pay_statement_ready', 'report_ready', 'callout_offer', 'lonework_escalated', 'lonework_help', 'webhook_disabled', 'sso_changed', 'data_exported', 'approval_requested', 'shift_assigned', 'claim_needs_approval', 'time_off_decided', 'cert_expiring']);
export const EMAIL_KIND: Record<string, 'transactional'> = Object.fromEntries(Object.keys(TEMPLATES).map((k) => [k, 'transactional' as const]));

export function transactionalFooter(template: string, locale: string): string {
  const name = process.env.COMPANY_LEGAL_NAME?.trim();
  const fr = locale.startsWith('fr');
  const who = fr
    ? `Message de service envoyé par FlexcityHeadquarters${name ? ` (${name})` : ''} pour votre organisation.`
    : `Service message sent by FlexcityHeadquarters${name ? ` (${name})` : ''} for your organization.`;
  if (!STAFF_NOTIFICATIONS.has(template)) return `—\n${who}`;
  return fr
    ? `—\n${who} Votre organisation choisit quels avis sont envoyés par courriel; les textos et les notifications se gèrent dans votre profil.`
    : `—\n${who} Your organization chooses which notices are emailed; texts and push notifications are managed in your profile.`;
}

export function hasEmailTemplate(template: string): boolean {
  return template in TEMPLATES;
}

/** Emails that go with a safety alert (services/notifications/sms.ts SAFETY_TEMPLATES): sent first. */
const SAFETY_EMAILS = ['lonework_escalated', 'lonework_help', 'callout_offer'];
const RETRY_AT_KEY = '_retryAt';
/** After the nth failure: 1, 2, 4, 8 minutes. */
const emailRetryMs = (failures: number) => 60_000 * 2 ** Math.min(Math.max(failures - 1, 0), 3);

/**
 * Sends one organization’s due emails, safety alerts first, under row-level security. Each one is
 * claimed first (`FOR UPDATE SKIP LOCKED`, then counted as an attempt and hidden until its retry
 * time) and that claim is committed before sending, so the API process that queued it and the
 * worker never both send it, and a send that hangs or outlasts a transaction is neither repeated
 * straight away nor holds a database connection. Retries up to 5 times with a growing wait;
 * the outcome is recorded on the row afterwards.
 */
export async function deliverEmailTenant(tenantId: string, mailer: Mailer, opts: { prisma?: PrismaClient; limit?: number } = {}): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  const safety = Prisma.join(SAFETY_EMAILS);
  // Links go to this organization's own address.
  const sub = await withTenant(tenantId, (tx) => tx.tenant.findUnique({ where: { id: tenantId }, select: { subdomain: true } }), { prisma: opts.prisma });
  const orgUrl = sub ? appUrl(sub.subdomain, '') : undefined;
  for (let i = 0; i < (opts.limit ?? 50); i++) {
    const r = await withTenant(
      tenantId,
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string; toEmail: string; template: string; params: Params; locale: string; attempts: number }>>`
          SELECT id, "toEmail", template, params, locale, attempts FROM "EmailOutbox"
           WHERE "sentAt" IS NULL AND attempts < 5
             AND (params->>${RETRY_AT_KEY} IS NULL OR (params->>${RETRY_AT_KEY})::timestamptz <= now())
           ORDER BY CASE WHEN template IN (${safety}) THEN 0 ELSE 1 END, "createdAt"
           LIMIT 1 FOR UPDATE SKIP LOCKED`;
        const m = rows[0];
        if (!m) return null;
        const attempts = m.attempts + 1;
        await tx.emailOutbox.update({ where: { id: m.id }, data: { attempts, params: { ...m.params, [RETRY_AT_KEY]: new Date(Date.now() + emailRetryMs(attempts)).toISOString() } as Prisma.InputJsonValue } });
        return { ...m, attempts };
      },
      { prisma: opts.prisma },
    );
    if (!r) break;
    let error: string | null = null;
    try {
      const { subject, text } = renderEmail(r.template, r.locale, r.params, orgUrl);
      await mailer.send({ to: r.toEmail, subject, text, html: emailHtml(subject, text, r.locale) });
    } catch (err) {
      error = String(err instanceof Error ? err.message : err).slice(0, 500);
    }
    // Once sent (or given up on), the message's contents are dropped: sign-in links and names
    // shouldn’t sit in the database where anyone with database access could read them. A failure
    // keeps the claim's retry time.
    await withTenant(
      tenantId,
      (tx) => tx.emailOutbox.update({ where: { id: r.id }, data: error ? { lastError: error, ...(r.attempts >= 5 ? { params: {} } : {}) } : { sentAt: new Date(), params: {}, lastError: null } }),
      { prisma: opts.prisma },
    );
    if (error) failed++;
    else sent++;
  }
  return { sent, failed };
}

/** Every organization's due emails (the worker, every minute). */
export async function deliverOutbox(prisma: PrismaClient, mailer: Mailer, batch = 50): Promise<{ sent: number; failed: number }> {
  let sent = 0;
  let failed = 0;
  for (const tenantId of await tenantIds(prisma)) {
    // One organization's trouble (a database error) doesn't hold up everyone after it.
    try {
      const r = await deliverEmailTenant(tenantId, mailer, { prisma, limit: batch });
      sent += r.sent;
      failed += r.failed;
    } catch (err) {
      logError('email delivery', err);
    }
  }
  return { sent, failed };
}
