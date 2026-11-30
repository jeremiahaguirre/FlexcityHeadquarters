/**
 * The static demo's sample city, in French. The recordings (demo-fixtures/) hold what the sample city
 * wrote itself, in English: its announcements and the names of its sites. A real city writes these in
 * its own language; in the demo, someone who switches to French sees them in French too, so the screens
 * aren't half English. Only whole strings listed here change; screen labels translate themselves.
 */
import { LOCALE_COOKIE, type Locale, normalizeLocale } from './i18n';

const SAMPLE_CITY = 'City of Lakeview (demo)';

/** Every sample string the demo shows in French (exported for the tests that keep it in step with the recordings). */
export const DEMO_FRENCH: Record<string, string> = {
  [SAMPLE_CITY]: 'Ville de Lakeview (démo)',
  'Lakeview Aquatic Centre': 'Centre aquatique Lakeview',
  'Willow Cove Beach': 'Plage Willow Cove',
  'Water Treatment Plant': 'Usine de traitement de l’eau',
  'Annual shutdown starts Monday': 'La fermeture annuelle commence lundi',
  'The leisure pool closes Monday at 6 a.m. for two weeks of maintenance. Lane swim moves to the main tank. Check your schedule for changes.':
    'La piscine récréative ferme lundi à 6 h pour deux semaines d’entretien. Les longueurs se font dans le bassin principal. Vérifiez votre horaire.',
  'Benefits enrolment closes Friday': 'Fin de l’inscription aux avantages sociaux vendredi',
  'Make your dental and health choices in the app by Friday at 4:30 p.m.': 'Faites vos choix d’assurance dentaire et maladie dans l’appli d’ici vendredi 16 h 30.',

  // People’s notes, messages, surveys and the rest of the sample text.
  // Pulse surveys
  'How was your work week?': 'Comment s’est passée votre semaine de travail?',
  'I feel safe raising concerns with my supervisor.': 'Je me sens à l’aise de faire part de mes préoccupations à mon superviseur.',
  'Your workload': 'Votre charge de travail',
  'Anything you’d like us to know?': 'Autre chose à nous dire?',
  'Fall check-in': 'Bilan d’automne',
  'Summer check-in': 'Bilan d’été',
  'Spring check-in': 'Bilan du printemps',
  'Too light': 'Trop légère',
  'About right': 'Correcte',
  'Too heavy': 'Trop lourde',
  'Four questions, about a minute. Anonymous: results only for groups of five or more.':
    'Quatre questions, environ une minute. Anonyme : résultats seulement pour les groupes de cinq personnes ou plus.',
  'Great team this summer.': 'Super équipe cet été.',
  'Lane ropes in the main tank need replacing.': 'Les câbles de couloir du grand bassin sont à remplacer.',
  'The new rotation board helps a lot.': 'Le nouveau tableau de rotation aide beaucoup.',
  'Breaks get skipped on busy Saturdays.': 'Les pauses sautent les samedis achalandés.',
  'More notice for schedule changes, please.': 'Plus de préavis pour les changements d’horaire, s’il vous plaît.',

  // Announcements and policies
  'Respectful workplace policy': 'Politique sur le milieu de travail respectueux',
  'Everyone has the right to a workplace free of harassment and violence. Report concerns to your supervisor or HR; reports are handled confidentially and promptly.':
    'Chacun a droit à un milieu de travail exempt de harcèlement et de violence. Signalez vos préoccupations à votre superviseur ou aux RH; les signalements sont traités rapidement et en toute confidentialité.',
  'Pool safety plan 2026': 'Plan de sécurité de la piscine 2026',
  'Every guard on deck carries a rescue tube and wears the guard uniform.\n\nRotate every 30 minutes; never leave a station unattended.\n\nReport every first-aid incident before the end of the shift.\n\nThe head guard checks the AED and first-aid kit at opening.':
    'Chaque sauveteur sur la plage de la piscine porte un tube de sauvetage et l’uniforme de sauveteur.\n\nRotation toutes les 30 minutes; ne laissez jamais un poste sans surveillance.\n\nSignalez chaque incident de premiers soins avant la fin du quart.\n\nLe chef sauveteur vérifie le DEA et la trousse de premiers soins à l’ouverture.',
  'Our organization does not tolerate harassment or violence. Report concerns to your supervisor, HR or the health and safety committee. Reports are investigated promptly and kept confidential as far as possible. Nobody will face reprisal for reporting in good faith.':
    'Notre organisation ne tolère ni le harcèlement ni la violence. Signalez vos préoccupations à votre superviseur, aux RH ou au comité de santé et de sécurité. Les signalements font l’objet d’une enquête rapide et restent confidentiels dans la mesure du possible. Personne ne subira de représailles pour un signalement fait de bonne foi.',
  'You may see personal information about the public and coworkers. Use it only for your job, never share it outside work, and report any loss or misuse to your supervisor right away.':
    'Vous pourriez voir des renseignements personnels sur le public et vos collègues. Utilisez-les seulement pour votre travail, ne les communiquez jamais hors du travail et signalez sans délai toute perte ou mauvaise utilisation à votre superviseur.',
  'Treat the public and coworkers with respect, follow safety procedures, be on time, and raise concerns early.':
    'Traitez le public et vos collègues avec respect, suivez les procédures de sécurité, soyez ponctuel et soulevez les problèmes tôt.',

  // Discipline and recognition
  'Missed the Saturday 9–2 shift; reached by phone at 10:15.': 'A manqué le quart du samedi de 9 h à 14 h; joint par téléphone à 10 h 15.',
  'Missed the October spinal-management in-service.': 'A manqué la formation interne d’octobre sur les blessures médullaires.',
  'Did not come in for the 6 a.m. opener. No call or text.': 'Ne s’est pas présenté à l’ouverture de 6 h. Aucun appel ni texto.',
  'Left the deep-end chair before the relief guard arrived (about 2 minutes, 3:40 p.m.).':
    'A quitté la chaise de la partie profonde avant l’arrivée du sauveteur de relève (environ 2 minutes, 15 h 40).',
  "Suspension: Jordan Singh\n\nWhat happened\n• Missed shift, Nov 3, 2026: Missed the Saturday 9–2 shift; reached by phone at 10:15.\n• Missed in-service, Oct 28, 2026: Missed the October spinal-management in-service.\n• Missed shift, Oct 20, 2026: Did not come in for the 6 a.m. opener. No call or text.\n• Safety procedure, Nov 5, 2026: Left the deep-end chair before the relief guard arrived (about 2 minutes, 3:40 p.m.).\n\nImpact\n\n\nWhat we discussed (including Jordan Singh's explanation)\n\n\nExpectation going forward\n\n\nSupport offered\n\n\nNext step if this continues":
    'Suspension : Jordan Singh\n\nCe qui s’est passé\n• Quart manqué, 3 nov. 2026 : A manqué le quart du samedi de 9 h à 14 h; joint par téléphone à 10 h 15.\n• Formation interne manquée, 28 oct. 2026 : A manqué la formation interne d’octobre sur les blessures médullaires.\n• Quart manqué, 20 oct. 2026 : Ne s’est pas présenté à l’ouverture de 6 h. Aucun appel ni texto.\n• Procédure de sécurité, 5 nov. 2026 : A quitté la chaise de la partie profonde avant l’arrivée du sauveteur de relève (environ 2 minutes, 15 h 40).\n\nConséquences\n\n\nCe dont nous avons discuté (y compris l’explication de Jordan Singh)\n\n\nAttentes pour la suite\n\n\nSoutien offert\n\n\nProchaine étape si la situation se répète',
  'My car broke down on Nov 3 and I called the head guard at 10:15. I have booked the next in-service.':
    'Ma voiture est tombée en panne le 3 novembre et j’ai appelé le chef sauveteur à 10 h 15. Je suis inscrit à la prochaine formation interne.',
  'Acknowledged by typing "Jordan Singh"': 'Confirmé en tapant « Jordan Singh »',
  'Spotted a weak swimmer early during public swim and made a calm, textbook assist.':
    'A repéré tôt un nageur en difficulté pendant le bain libre et a fait une intervention calme et exemplaire.',

  // Performance reviews
  '2026 season review': 'Évaluation de la saison 2026',
  'Junior guard mentoring': 'Mentorat des jeunes sauveteurs',
  'Recertify National Lifeguard before it lapses': 'Renouveler le Sauveteur national avant son expiration',
  'Lead two in-service sessions': 'Animer deux séances de formation interne',
  'Mentor a new guard': 'Encadrer un nouveau sauveteur',
  'A busy summer. I ran the July in-service on spinal management and covered most of the early opens. I would like support getting my instructor certification next year.':
    'Un été chargé. J’ai animé la formation interne de juillet sur les blessures médullaires et couvert la plupart des ouvertures matinales. J’aimerais du soutien pour obtenir ma certification de moniteur l’an prochain.',
  'First aid recertification': 'Recertification en secourisme',

  // The pool: schedule notes, stations, the shift log
  'Hosted with the Lakeview Aquajets. Main tank closed to public swim; deck and bleachers busy.':
    'Organisé avec les Aquajets de Lakeview. Grand bassin fermé au bain libre; plage et gradins achalandés.',
  'No school: expect families from mid-morning.': 'Pas d’école : attendez-vous à des familles dès le milieu de la matinée.',
  'Facility safety plan: two NL guards whenever the pool is open.': 'Plan de sécurité de l’installation : deux sauveteurs SN dès que la piscine est ouverte.',
  '25 m, 6 lanes': '25 m, 6 couloirs',
  'Shallow chair': 'Chaise, partie peu profonde',
  'Deep end chair': 'Chaise, partie profonde',
  Roving: 'Ronde',
  'Certified lifeguard on deck': 'Sauveteur certifié sur la plage de la piscine',
  'Asthma: inhaler in swim bag': 'Asthme : inhalateur dans le sac de natation',
  'Wet floor by the family change room drain. Cones out, maintenance told.': 'Plancher mouillé près du drain du vestiaire familial. Cônes installés, entretien avisé.',
  'Spare rescue tubes moved to the guard room. AED pads replaced; next expiry in March.':
    'Tubes de sauvetage de rechange déplacés au local des sauveteurs. Électrodes du DEA remplacées; prochaine expiration en mars.',
  'Waterslide closed: crack in the third flume section. Facilities work order 24-118 opened.':
    'Glissade fermée : fissure dans la troisième section. Bon de travail 24-118 ouvert aux installations.',
  '13 years old by the exam, or holds Bronze Star': '13 ans à l’examen, ou détient l’Étoile de bronze',
  'Holds Bronze Medallion': 'Détient la Médaille de bronze',
  '16 years old by the exam; holds Bronze Cross and Standard First Aid': '16 ans à l’examen; détient la Croix de bronze et le Secourisme général',

  // The union
  'Summer split shifts': 'Quarts fractionnés d’été',
  'Several of you have raised the 6–10 a.m. / 4–8 p.m. splits on the summer schedule. Post your experience here before Thursday’s labour-management meeting.':
    'Plusieurs d’entre vous ont soulevé les quarts fractionnés de 6 h à 10 h et de 16 h à 20 h à l’horaire d’été. Faites part de votre expérience ici avant la réunion patronale-syndicale de jeudi.',
  'The gap means a 40-minute drive twice a day for me. Could the morning block move to 7–11?':
    'La coupure m’oblige à faire 40 minutes de route deux fois par jour. Le bloc du matin pourrait-il passer de 7 h à 11 h?',
  'Overtime offered outside seniority order': 'Heures supplémentaires offertes hors de l’ordre d’ancienneté',
  'Split shifts scheduled without the agreed notice': 'Quarts fractionnés planifiés sans le préavis convenu',

  // Messages, trades, time off, availability, banked time
  'Could you take my evening shift? I have a night class that week.': 'Pourrais-tu prendre mon quart du soir? J’ai un cours du soir cette semaine-là.',
  'Family wedding': 'Mariage dans la famille',
  'Family day': 'Journée en famille',
  'Welcome to the team! You’ll shadow on Saturdays this month. Ask anything here.':
    'Bienvenue dans l’équipe! Tu feras de l’observation les samedis ce mois-ci. Pose tes questions ici.',
  'See you Saturday at 8. We’ll start with the opening checklist.': 'À samedi, 8 h. On commencera par la liste de vérification d’ouverture.',
  'In-service Thursday at 7 p.m. in the deep end: spinal boarding and the new AED. Bring your rescue tube.':
    'Formation interne jeudi à 19 h dans la partie profonde : planche dorsale et le nouveau DEA. Apportez votre tube de sauvetage.',
  'I can set up the spinal board stations at 6:45.': 'Je peux installer les postes de planche dorsale à 18 h 45.',
  'Hi! Could I swap Saturday’s 6 a.m. for the Sunday afternoon shift? My course moved.':
    'Bonjour! Pourrais-je échanger le quart de 6 h samedi contre celui de dimanche après-midi? Mon cours a été déplacé.',
  'Sure. Post it on the board and I’ll approve the trade as soon as someone takes it.':
    'Bien sûr. Publie-le au tableau et j’approuverai l’échange dès que quelqu’un le prendra.',
  'Posted. Thank you!': 'C’est publié. Merci!',
  'Nine guards came to Thursday’s in-service. Can their two hours go on this pay run?':
    'Neuf sauveteurs sont venus à la formation interne de jeudi. Leurs deux heures peuvent-elles aller sur cette paie?',
  'Yes. Send me the sign-in sheet and I’ll add them today.': 'Oui. Envoie-moi la feuille de présence et je les ajoute aujourd’hui.',
  'Pump station 4 readings look good. Can you check the chlorine analyzer at the reservoir first thing tomorrow?':
    'Les relevés de la station de pompage 4 sont bons. Peux-tu vérifier l’analyseur de chlore au réservoir demain à la première heure?',
  'Will do, I’ll be there at 7 and send you the numbers.': 'D’accord, j’y serai à 7 h et je t’envoie les chiffres.',
  'Swapping so I can make my sister’s convocation.': 'J’échange pour assister à la collation des grades de ma sœur.',
  'Approved. Both of you are covered.': 'Approuvé. Vous êtes tous les deux couverts.',
  'Swim meet set-up, Oct 18 (banked at 1.5×)': 'Montage de la compétition de natation, 18 oct. (mis en banque à 1,5×)',
  'Opening balance: overtime banked on the summer schedule': 'Solde d’ouverture : heures supplémentaires mises en banque à l’horaire d’été',
  'Mornings work with my classes': 'Les matins conviennent à mes cours',

  // Working alone, the fleet, injuries
  'Pump station 4, lower level': 'Station de pompage 4, niveau inférieur',
  'Valve inspection': 'Inspection de vannes',
  'Pool mechanical room': 'Salle mécanique de la piscine',
  'Chlorine feed check before opening': 'Vérification du dosage de chlore avant l’ouverture',
  'Tandem plow truck': 'Camion chasse-neige à essieu tandem',
  'Water service pickup': 'Camionnette du service de l’eau',
  'Ice resurfacer': 'Surfaceuse à glace',
  'Driver’s licence seen at hiring; birth date not kept on file.': 'Permis de conduire vu à l’embauche; date de naissance non conservée au dossier.',
  'Slipped on stairs': 'A glissé dans l’escalier',
  'Strained lower back lifting a pool cover reel': 'Entorse lombaire en soulevant un enrouleur de toile de piscine',

  // Expenses and positions
  'Parking at the training centre': 'Stationnement au centre de formation',
  'Water treatment course, Ridgeview': 'Cours de traitement de l’eau, Ridgeview',
  'Lakeview to Ridgeview and back': 'Aller-retour Lakeview–Ridgeview',
  Lunch: 'Dîner',
  'Leads the facilities maintenance crew': 'Dirige l’équipe d’entretien des installations',
  'Plant and distribution crew': 'Équipe de l’usine et de la distribution',
  'Test receiver (switched off)': 'Récepteur d’essai (désactivé)',

  // Hiring
  'Lifeguard (summer)': 'Sauveteur (été)',
  'I guarded at the YMCA last summer and would love to join your team.': 'J’ai été sauveteur au YMCA l’été dernier et j’aimerais beaucoup me joindre à votre équipe.',
  'Two summers guarding at a community pool in Ridgeview. I’m available evenings and weekends from May.':
    'Deux étés comme sauveteur à une piscine communautaire de Ridgeview. Je suis disponible les soirs et les fins de semaine à partir de mai.',
  'I’m finishing my National Lifeguard course in March and would love to start this summer.':
    'Je termine mon cours de Sauveteur national en mars et j’aimerais commencer cet été.',
  'Bilingual (English and French). I guarded at a lake beach in Quebec last year.': 'Bilingue (anglais et français). J’ai été sauveteur à une plage de lac au Québec l’an dernier.',
  'National Lifeguard, Standard First Aid': 'Sauveteur national, Secourisme général',
  'National Lifeguard (Pool), Standard First Aid with CPR-C, Swim Instructor': 'Sauveteur national (piscine), Secourisme général avec RCR-C, Moniteur de natation',
  'Bronze Cross, Standard First Aid': 'Croix de bronze, Secourisme général',
  'National Lifeguard (Waterfront)': 'Sauveteur national (plage)',
};

/** The language the demo is showing: the saved choice (set by the language switch or ?lang=). */
export function demoLocale(): Locale {
  if (typeof document === 'undefined') return 'en-CA';
  const saved = document.cookie.split('; ').find((c) => c.startsWith(`${LOCALE_COOKIE}=`))?.split('=')[1];
  return normalizeLocale(saved);
}

/** A copy of a recorded response with the sample city's own words in French. The recording is not changed. */
export function frenchSample<T>(body: T): T {
  if (typeof body === 'string') return (DEMO_FRENCH[body] ?? body) as T;
  if (Array.isArray(body)) return body.map((v) => frenchSample(v)) as T;
  // Plain records only: a download (Blob) or anything else passes through untouched.
  if (body && typeof body === 'object' && Object.getPrototypeOf(body) === Object.prototype) {
    return Object.fromEntries(Object.entries(body).map(([k, v]) => [k, frenchSample(v)])) as T;
  }
  return body;
}

