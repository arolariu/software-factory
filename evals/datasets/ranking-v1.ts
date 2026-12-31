import type { Answer } from '../scorers/spans.js';

type Language = 'en' | 'fr' | 'zh';
type Probe = {
  text: string;
  answer: Answer | null;
  direction: string;
  control: null | 'negative' | 'partial' | 'literal' | 'copy';
};
type Topic = [
  Language, string, string, string, string, string,
  [string, string, string] | [string], [string, string, string] | [string],
];

// Authored pairs: document, neighboring passage, symbol, competing symbol,
// secondary symbol and questions (English, French, Chinese). No indexer or
// tokenizer participates in the ground truth.
function repository(name: string, suite: 'english' | 'multilingual', topics: Topic[], copy: string, absent: string) {
  const files: Record<string, string> = {};
  const spans: Answer[] = [];
  const cases: Probe[] = [];
  const languages = ['en', 'fr', 'zh'];
  function section(path: string, text: string): Answer {
    const start = Buffer.byteLength(files[path] ?? '');
    files[path] = (files[path] ?? '') + text;
    const span = { path, kind: 'section' as const, start, end: start + Buffer.byteLength(text), text };
    spans.push(span);
    return span;
  }
  function declaration(path: string, title: string): Answer {
    const prefix = (files[path] ?? '') + 'export function ';
    const text = `${title}(unit: number)`;
    files[path] = prefix + text + ' {}\n';
    const start = Buffer.byteLength(prefix);
    const span = { path, kind: 'declaration' as const, start, end: start + Buffer.byteLength(title), text };
    spans.push(span);
    return span;
  }
  section('README.md', `# ${name}\n[Field notes](docs/01.md#notes) and [revision policy](docs/revisions.md).\n`);
  section('docs/revisions.md', '# Notes\nUse the pale column for retired values. Never overwrite a signed revision.\n');
  for (const [i, [language, text, neighbor, symbol, alternate, other, prose, code]] of topics.entries()) {
    const page = `docs/0${i + 1}.md`;
    const source = `src/${name}.ts`;
    section(page, `# Notes\n[${name}](../README.md) · série ${i + 1} · 记录\n`);
    if (i % 2) section(page, neighbor + '\n');
    const passage = section(page, text + '\n');
    if (!(i % 2)) section(page, neighbor + '\n');
    declaration(source, alternate);
    if (i % 2) declaration(source, other);
    const signature = declaration(source, symbol);
    if (!(i % 2)) declaration(source, other);
    for (const [queries, answer] of [[prose, passage], [code, signature]] as const) {
      queries.forEach((query, j) => cases.push({ text: query, answer, direction: `${languages[j]}-${language}`, control: null }));
    }
    cases.push({ text: symbol, answer: signature, direction: `${language}-${language}`, control: 'literal' });
    if (i === 0) cases.push({ text: `\`${symbol}\` and \`${absent}\``, answer: signature, direction: 'en-en', control: 'partial' });
  }
  const original = section('docs/notice.md', `# Bulletin\n${copy}\n`);
  section('docs/archive.md', '# Earlier\nThis entry has been moved to the back of the folder.\n');
  section('docs/archive.md', `# Bulletin\n${copy} \t\n`);
  cases.push({ text: copy, answer: original, direction: 'en-en', control: 'copy' },
    { text: `\`${absent}\``, answer: null, direction: 'en-en', control: 'negative' },
    { text: '  ', answer: null, direction: 'en-en', control: 'negative' });
  return { name, suite, files, spans, cases };
}

export function rankingFamilies() {
  return [
    repository('kiln', 'english', [
      ['en', '# Cooling\nKeep the damper shut until the shelf probe falls below 80 degrees before unloading the pottery.',
        '# Heating\nOpen the damper to vent vapour during the first firing ramp. Leave the probe plugged in.',
        'estimateGlazeShrinkage', 'estimateClayShrinkage', 'recordGlazeThickness',
        ['At what temperature may the fired pots come out?'], ['Predict how much the glaze contracts']],
      ['en', '# Bisque tags\nMark cracked pieces with two cobalt dots underneath the foot so they are never glazed.',
        '# Glaze tags\nA single cobalt dot flags a missing test tile. Put it beside the handle.',
        'reserveKilnShelf', 'releaseKilnShelf', 'reserveDryingRack',
        ['How are cracked pieces marked?'], ['Book a shelf in the kiln']],
      ['en', '# Ash collection\nPass the cooled ash through a copper sieve twice before weighing a batch.',
        '# Batch log\nRecord the dry weight of each batch and the copper content of the glaze.',
        'restoreFiringCurve', 'storeFiringCurve', 'restoreDryingCurve',
        ['How many times should the ash be sifted?'], ['Bring back a saved firing curve']],
    ], 'Place the porcelain witness cone on the lowest ledge.', 'etchCrystalFlute'),
    repository('orchard', 'english', [
      ['en', '# Picking\nMeasure pear firmness just below the stem; a reading under six means harvest this morning.',
        '# Packing\nAvoid lifting pears by the stem. Pack six per tray on firm card.',
        'assignPickingCrew', 'dismissPickingCrew', 'assignPruningCrew',
        ['Which reading means the pears are ready to pick?'], ['Allocate workers for the fruit harvest']],
      ['en', '# Resin\nSeal a new graft with warm wax before wrapping the union in cotton.',
        '# Thaw\nRemove the cotton from last winter’s graft once the new shoot reaches a palm in length.',
        'countFailedGrafts', 'countFreshGrafts', 'markFailedGraft',
        ['What seals the graft before it is wrapped?'], ['Count the grafts that did not take']],
      ['en', '# Traps\nReplace sticky cards on the south fence after three moths have been caught.',
        '# Predators\nThree occupied boxes on the north fence can reduce moth damage.',
        'mapMothSightings', 'mapBeetleSightings', 'purgeMothSightings',
        ['When should the moth traps be changed?'], ['Plot where moths were spotted']],
      ['en', '# Saplings\nLeave a bare circle of soil the width of a boot around the stem when spreading mulch.',
        '# Mature trees\nSpread mulch all the way to the trunk only after the second winter.',
        'scheduleSaplingWatering', 'scheduleSaplingInspection', 'cancelSaplingWatering',
        ['How far from a young tree does the mulch stop?'], ['Schedule watering for the saplings']],
    ], 'Hang the striped bucket beside the cider press.', 'bottlePlumBrandy'),
    repository('loom', 'english', [
      ['en', '# Warp\nTie a linen loop to every twelfth warp thread to keep count during dressing.',
        '# Weft\nWeft threads are counted by colour. Never leave a loop at the selvage.',
        'reverseWarpPattern', 'copyWarpPattern', 'reverseWeftPattern',
        ['How often do we tie a counting loop?'], ['Flip the warp pattern backwards']],
      ['en', '# Fringe\nSteam both ends for ninety seconds before trimming the fringe with shears.',
        '# Panels\nPress the middle panel without steam; trim both seams after cooling.',
        'calculateFringeLength', 'calculatePanelLength', 'recordFringeLength',
        ['How long is the fringe steamed?'], ['Compute the length of the fringe']],
      ['en', '# Jam\nRaise the reed and pull the slack yarn towards the cloth beam to free a stuck shuttle.',
        '# Shuttle care\nWipe loose yarn from the shuttle track before lowering the reed.',
        'locateBrokenReed', 'locateSpareReed', 'replaceBrokenReed',
        ['What frees a jammed shuttle?'], ['Find the damaged reed']],
      ['en', '# Rinse\nA spoonful of vinegar in the last rinse keeps the madder red from running.',
        '# Dye bath\nMadder red darkens if left in the hot bath overnight. Rinse in cool water.',
        'blendMadderDye', 'measureMadderDye', 'blendIndigoDye',
        ['How do I stop red dye bleeding during washing?'], ['Mix a new madder dye']],
      ['en', '# Storage\nWind spare silk on a paper core, then close the ends with beeswax.',
        '# Display\nUse an open wooden core for display silk to keep both ends visible.',
        'unwrapSilkRoll', 'wrapSilkRoll', 'unwrapLinenRoll',
        ['How are the ends of stored silk protected?'], ['Unwrap the roll of silk']],
    ], 'Keep the brass bobbin gauge next to the treadle.', 'unpickVelvetSeam'),
    repository('museum', 'multilingual', [
      ['en', '# Loan crates\nWait a full day after delivery before opening a crate of painted wooden masks.',
        '# Returning crates\nReplace the foam around painted masks before handing the loan back to the courier.',
        'recordMaskDamage', 'recordCrateDamage', 'clearMaskDamage',
        ['When can a shipment of masks be opened?', 'Combien de temps attendre avant de déballer les masques ?', '运来的面具要放多久才能拆箱？'],
        ['Log damage to a mask', 'Consigner les dégâts sur un masque', '登记面具的破损情况']],
      ['fr', '# Tapisseries\nRetourner les tentures murales tous les quatre mois afin de limiter la décoloration.',
        '# Rideaux\nLaver les rideaux des fenêtres de la galerie deux fois par an.',
        'réserverVitrine', 'libérerVitrine', 'réserverGalerie',
        ['How frequently are the wall hangings rotated?', 'À quel rythme faut-il retourner les tapisseries ?', '墙上的挂毯隔多久翻转一次？'],
        ['Reserve a display cabinet', 'Mettre une vitrine de côté', '预订一个展柜']],
      ['zh', '# 玻璃底片\n只用无酸纸包裹每张底片，竖直存入灰色盒子。',
        '# 展览照片\n彩色照片平放在透明袋里，按展览日期排列。',
        '登记底片编号', '查询底片编号', '登记照片尺寸',
        ['How should glass negatives be stored?', 'Comment conserver les négatifs sur verre ?', '玻璃底片用什么材料包好？'],
        ['Register a negative’s serial number', 'Enregistrer le numéro du négatif', '给底片登记编号']],
    ], 'Only lift marble busts with the padded sling.', 'issueBronzePermit'),
    repository('tram', 'multilingual', [
      ['en', '# Lost umbrellas\nDeliver umbrellas left on the last tram to the east depot on Saturday.',
        '# Lost wallets\nDrivers take wallets to the station office at the end of each shift.',
        'rerouteNightTram', 'rerouteMorningTram', 'inspectNightTram',
        ['Where do forgotten umbrellas go?', 'Où envoyer les parapluies oubliés dans le tram ?', '乘客遗落的雨伞送到哪里？'],
        ['Divert the night tram', 'Modifier le trajet du tram de nuit', '更改夜班电车的线路']],
      ['fr', '# Terminus\nLes jours de marché, la rame fait demi-tour devant la poste au lieu du théâtre.',
        '# Départ\nLe premier tram quitte la place du marché à six heures, même le dimanche.',
        'imprimerBilletRéduit', 'imprimerBilletEntier', 'annulerBilletRéduit',
        ['Where does the tram turn back on market days?', 'Quel est le terminus pendant le marché ?', '集市那天电车在哪里掉头？'],
        ['Print a discounted ticket', 'Imprimer un billet à tarif réduit', '打印优惠车票']],
      ['zh', '# 站台结冰\n清晨先在坡道上撒细沙，再开放无障碍通道。',
        '# 车窗结冰\n用软刷除去车窗上的冰，禁止使用热水。',
        '检查车门间隙', '调整车门间隙', '检查车窗密封',
        ['How is an icy platform ramp treated?', 'Que mettre sur la rampe verglacée du quai ?', '站台坡道结冰了怎么办？'],
        ['Inspect the door clearance', 'Vérifier le jeu des portes du tram', '检查车门的缝隙']],
    ], 'Send the yellow route stencil to the signal cabin.', 'weighDieselLocomotive'),
    repository('bakery', 'multilingual', [
      ['en', '# Laminated dough\nFold the butter block into the pastry three times, chilling between turns.',
        '# Short pastry\nRub cold butter into the flour and shape a block without folding.',
        'portionPastryDough', 'portionBreadDough', 'kneadPastryDough',
        ['How many folds does the puff pastry need?', 'Combien de tours pour la pâte feuilletée ?', '酥皮面团要折叠几次？'],
        ['Divide the pastry dough into portions', 'Diviser la pâte à pâtisserie en portions', '把点心面团分成小份']],
      ['fr', '# Châtaignes\nTamiser la farine de châtaigne avec une pincée de sel avant de verser le lait.',
        '# Sarrasin\nAjouter le sel à la farine de sarrasin après avoir mélangé le lait et les œufs.',
        'peserFarineChâtaigne', 'peserFarineBlé', 'tamiserFarineChâtaigne',
        ['What is sifted with chestnut flour?', 'Que faut-il tamiser avec la farine de châtaigne ?', '栗子粉过筛时加入什么？'],
        ['Weigh the chestnut flour', 'Mesurer le poids de la farine de châtaigne', '称量栗子粉']],
      ['zh', '# 豆沙馅\n红豆蒸熟后趁热压成泥，加入两勺桂花糖。',
        '# 芝麻馅\n黑芝麻炒香后研磨，混入蜂蜜和少许盐。',
        '计算月饼售价', '计算月饼成本', '修改月饼售价',
        ['What sweetens the red bean filling?', 'Avec quoi sucrer la pâte de haricots rouges ?', '豆沙馅用什么糖调味？'],
        ['Calculate the selling price of mooncakes', 'Calculer le prix de vente des gâteaux de lune', '计算月饼的销售价格']],
    ], 'Brush the rye tins with sunflower oil.', 'fermentApricotWine'),
  ];
}
