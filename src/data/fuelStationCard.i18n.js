/**
 * Strings of src/data/fuelStationCard.js — a filling station's card in the
 * map key: its identity (hours, card payment, services) and its price board.
 *
 * The services are the feed's 27 values (`FUEL_FR_SERVICES` in
 * `fuelPricesFeed.js`), shortened for a card: « DAB (Distributeur automatique
 * de billets) » is « Distributeur de billets ». The pump codes on the board
 * (B7, E5, E10, E85, LPG) are the EU labels on every nozzle (EN 16942), the
 * same in both languages.
 */
import { defineMessages } from '../i18n/messages.js';

export default defineMessages({
  board: {
    caption: { fr: 'Prix au litre', en: 'Price per litre' },
    /** The pump names, as on a totem. */
    names: {
      gazole: { fr: 'Gazole', en: 'Diesel' },
      sp95: { fr: 'SP95', en: 'SP95' },
      sp98: { fr: 'SP98', en: 'SP98' },
      e10: { fr: 'SP95-E10', en: 'SP95-E10' },
      e85: { fr: 'E85', en: 'E85' },
      gplc: { fr: 'GPLc', en: 'LPG' },
    },
    declared: {
      fr: (when) => `Déclarés le ${when}`,
      en: (when) => `Declared ${when}`,
      sample: ['26/11 12:35'],
    },
    olderPrice: {
      fr: (when) => `prix du ${when}`,
      en: (when) => `price of ${when}`,
      sample: ['20/11'],
    },
    shortage: { fr: 'En rupture', en: 'Out of stock' },
    noPrice: {
      fr: 'Aucun prix récent déclaré par la station.',
      en: 'The station declared no recent price.',
    },
    rank: {
      p1: { fr: 'Parmi les 20 % les moins chers de France', en: 'Among the cheapest 20% in France' },
      p2: { fr: 'Moins cher que la moyenne en France', en: 'Cheaper than most of France' },
      p3: { fr: 'Dans la moyenne de France', en: 'Around the French average' },
      p4: { fr: 'Plus cher que la moyenne en France', en: 'Dearer than most of France' },
      p5: { fr: 'Parmi les 20 % les plus chers de France', en: 'Among the dearest 20% in France' },
    },
  },
  identity: {
    access: { fr: 'TotalEnergies Access', en: 'TotalEnergies Access' },
    otherNetwork: { fr: 'Autre réseau', en: 'Other network' },
    motorway: { fr: 'Station d’autoroute', en: 'Motorway station' },
    road: { fr: 'Station sur route', en: 'Roadside station' },
    place: {
      fr: (postcode, city) => `${postcode} ${city}`,
      en: (postcode, city) => `${city} ${postcode}`,
      sample: ['69009', 'Lyon'],
    },
  },
  rows: {
    today: { fr: 'Aujourd’hui', en: 'Today' },
    payment: { fr: 'Paiement', en: 'Payment' },
    services: { fr: 'Services', en: 'Services' },
    allDay: { fr: 'Ouvert 24 h/24', en: 'Open 24 hours' },
    closedToday: { fr: 'Fermé aujourd’hui', en: 'Closed today' },
    openUntil: {
      fr: (slots, until) => `${slots} · ouvert jusqu’à ${until}`,
      en: (slots, until) => `${slots} · open until ${until}`,
      sample: ['06:30–21:30', '21:30'],
    },
    opensAt: {
      fr: (slots, at) => `${slots} · fermé, ouvre à ${at}`,
      en: (slots, at) => `${slots} · closed, opens at ${at}`,
      sample: ['06:30–21:30', '06:30'],
    },
    closedNow: {
      fr: (slots) => `${slots} · fermé`,
      en: (slots) => `${slots} · closed`,
      sample: ['06:30–21:30'],
    },
    slotJoin: { fr: ' et ', en: ' and ' },
    cardPump: { fr: 'Carte bancaire 24 h/24 à la pompe', en: 'Card at the pump, 24/7' },
    noCardPump: { fr: 'Aux heures d’ouverture seulement', en: 'During opening hours only' },
    loading: { fr: 'Horaires et services…', en: 'Hours and services…' },
  },
  services: {
    bottledGas: { fr: 'Gaz en bouteille', en: 'Bottled gas' },
    cardPump: { fr: 'Automate CB 24/24', en: '24/7 card pump' },
    tyreAir: { fr: 'Gonflage', en: 'Tyre air' },
    foodShop: { fr: 'Boutique alimentaire', en: 'Food shop' },
    hgvLane: { fr: 'Piste poids lourds', en: 'HGV lane' },
    cashMachine: { fr: 'Distributeur de billets', en: 'Cash machine' },
    shop: { fr: 'Boutique', en: 'Shop' },
    premiumFuel: { fr: 'Carburant additivé', en: 'Premium fuel' },
    carWash: { fr: 'Lavage automatique', en: 'Car wash' },
    toilets: { fr: 'Toilettes', en: 'Toilets' },
    handWash: { fr: 'Lavage manuel', en: 'Hand wash' },
    parcels: { fr: 'Relais colis', en: 'Parcel point' },
    takeaway: { fr: 'Vente à emporter', en: 'Takeaway' },
    laundry: { fr: 'Laverie', en: 'Laundry' },
    additives: { fr: 'Additifs', en: 'Fuel additives' },
    rental: { fr: 'Location de véhicules', en: 'Vehicle rental' },
    wifi: { fr: 'Wi-Fi', en: 'Wi-Fi' },
    repairs: { fr: 'Atelier', en: 'Repairs' },
    restaurant: { fr: 'Restauration', en: 'Restaurant' },
    evCharging: { fr: 'Bornes de recharge', en: 'EV charging' },
    heatingOil: { fr: 'Fioul domestique', en: 'Heating oil' },
    paraffin: { fr: 'Pétrole lampant', en: 'Paraffin' },
    babyRoom: { fr: 'Espace bébé', en: 'Baby room' },
    bar: { fr: 'Bar', en: 'Bar' },
    showers: { fr: 'Douches', en: 'Showers' },
    campervans: { fr: 'Aire de camping-cars', en: 'Campervan area' },
    cng: { fr: 'GNV', en: 'CNG' },
  },
  emblem: {
    generic: { fr: 'Station-service', en: 'Filling station' },
  },
});
