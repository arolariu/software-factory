// Language of the target, evidence type, source and three independent queries (en, fr, zh).
type Example = [Language, 'short' | 'long' | 'section' | 'symbol', string, string, string, string];
const languages = ['en', 'fr', 'zh'] as const;
type Language = typeof languages[number];

const examples: Example[] = [
  ['en', 'section', 'To preserve old photographs keep the prints in an acid-free album away from direct sunlight.',
    'How can I stop vintage pictures from fading?', 'Comment conserver des photos anciennes ?', '怎么保存老照片不褪色？'],
  ['en', 'short', 'Lost luggage compensation',
    'Airline reimbursement for missing bags', 'Quelle indemnité pour une valise perdue ?', '航空公司丢失行李如何赔付？'],
  ['en', 'long', 'Route observation notes: A migrating whale surfaces to breathe before diving again. Record the position of each spout to map the seasonal journey along the coast. '.repeat(10),
    'Tracking whale migration along the shoreline', 'Comment suivre la migration des baleines ?', '沿海鲸鱼迁徙路线如何跟踪？'],
  ['en', 'section', 'In the greenhouse, drip irrigation delivers water directly to tomato roots through narrow tubes.',
    'Watering tomatoes by drip in a greenhouse', 'Comment irriguer les tomates sous serre au goutte-à-goutte ?', '大棚西红柿怎样进行滴灌？'],
  ['en', 'section', 'To tune a violin, adjust the tension in each string until the pitch matches the reference note.',
    'Set the right pitch on violin strings', 'Comment accorder un violon ?', '调节小提琴琴弦的音高'],
  ['en', 'symbol', 'calculate_shipping_cost(weight, destination)',
    'Estimate parcel delivery fees based on weight', 'Calcul des frais d’expédition selon le poids', '根据重量计算包裹运费'],
  ['en', 'symbol', 'rotate_image_clockwise(pixels, angle)',
    'Turn an image to the right', 'Faire pivoter une image dans le sens horaire', '将图片顺时针旋转一定角度'],
  ['en', 'symbol', 'convert_celsius_to_fahrenheit(temperature)',
    'Temperature conversion from Celsius into Fahrenheit', 'Convertir des degrés Celsius en Fahrenheit', '摄氏温度转华氏温度'],
  ['en', 'symbol', 'cancel_hotel_reservation(booking)',
    'Remove a hotel booking', 'Annuler la réservation d’une chambre d’hôtel', '取消酒店客房预订'],
  ['fr', 'short', 'Renouvellement du passeport',
    'Renew an expired passport', 'Remplacer mon titre de voyage expiré', '护照到期如何换发？'],
  ['fr', 'section', 'Pour isoler le grenier, posez de la laine de verre entre les poutres du toit afin de réduire les pertes thermiques.',
    'Insulating an attic to prevent heat loss', 'Comment limiter les déperditions de chaleur par la toiture ?', '阁楼屋顶怎样铺设隔热材料？'],
  ['fr', 'long', 'Pendant la récolte du raisin, les vendangeurs déposent les grappes dans des caisses. Le pressoir extrait ensuite le jus destiné à la fermentation du vin. '.repeat(8),
    'From grape harvest to pressing juice for wine', 'Comment presse-t-on le raisin après les vendanges ?', '酿酒时如何把采摘的葡萄榨汁？'],
  ['fr', 'section', 'Une rampe amovible permet aux voyageurs en fauteuil roulant de monter dans le train depuis le quai.',
    'Wheelchair access when boarding a train', 'Accès au train pour une personne en fauteuil roulant', '轮椅乘客怎样从站台上火车？'],
  ['fr', 'section', 'Pour recycler les piles usagées, apportez-les à un point de collecte spécialisé plutôt que de les jeter à la poubelle.',
    'Where can I recycle used batteries?', 'Où déposer les vieilles piles électriques ?', '废旧电池应该送到哪里回收？'],
  ['fr', 'symbol', 'calculer_intérêts_du_prêt(montant, taux)',
    'Compute loan interest from principal and rate', 'Calcul des intérêts sur un emprunt', '按照利率计算贷款利息'],
  ['fr', 'symbol', 'traduire_sous_titres(film, langue)',
    'Translate movie subtitles to another language', 'Traduction des sous-titres de cinéma', '将电影字幕翻译成另一种语言'],
  ['fr', 'symbol', 'réserver_billets_de_concert(spectacle, places)',
    'Book concert tickets', 'Acheter des places pour un concert', '预订音乐会门票'],
  ['fr', 'symbol', 'détecter_fuite_de_gaz(capteur)',
    'Sensor for detecting gas leaks', 'Repérer une fuite de gaz avec un détecteur', '用传感器检测燃气泄漏'],
  ['zh', 'short', '珊瑚礁保护',
    'Conservation of coral reefs', 'Comment protéger les récifs coralliens ?', '如何维护海底珊瑚生态？'],
  ['zh', 'section', '制作陶瓷花瓶时，先用拉坯机将湿黏土塑造成形，晾干后再放进窑中烧制。',
    'Making a clay vase on a pottery wheel', 'Façonner un vase en argile avant la cuisson', '怎样用黏土拉坯制作陶瓷花瓶？'],
  ['zh', 'section', '沙漠里的骆驼将脂肪储存在驼峰中，食物短缺时可以利用这些储备获取能量。',
    'How does a camel store energy in its hump?', 'À quoi servent les réserves de graisse dans la bosse du chameau ?', '骆驼的驼峰为何能储存能量？'],
  ['zh', 'long', '大熊猫主要以竹子为食。研究人员在山林中记录新鲜竹笋的分布，观察熊猫每天进食的时间和数量。'.repeat(8),
    'Studying the feeding habits of giant pandas that eat bamboo', 'Observer les pandas géants qui mangent du bambou', '野外大熊猫每天吃多少竹子？'],
  ['zh', 'section', '每年春天，园丁剪掉苹果树上枯萎的枝条，让阳光照进树冠，促进新芽生长。',
    'Pruning dead branches on apple trees in spring', 'Comment tailler les pommiers au printemps ?', '春季如何修剪苹果树的枯枝？'],
  ['zh', 'symbol', '计算圆的面积(半径)',
    'Find the area of a circle from its radius', 'Calculer la surface d’un cercle à partir du rayon', '已知半径求圆面积'],
  ['zh', 'symbol', '生成每月工资单(员工, 月份)',
    'Generate monthly employee payslips', 'Créer les fiches de paie mensuelles des employés', '为员工生成月度工资单'],
  ['zh', 'symbol', '查询航班延误时间(航班号)',
    'Look up flight delays by flight number', 'Connaître le retard d’un vol à partir de son numéro', '按航班号查询飞机晚点时间'],
  ['zh', 'symbol', '压缩音频文件(声音, 比特率)',
    'Compress audio at a given bitrate', 'Compresser un fichier audio selon le débit', '按照比特率压缩声音文件'],
];

export function qualification() {
  const files: Record<string, string> = { 'README.md': ' ',
    'a.md': 'The hotel reception desk provides secure overnight storage for suitcases.',
    'b.md': 'Une carte d’identité est demandée au guichet de la gare.',
    'c.md': '陶瓷制品的运输包装应该填充柔软材料。',
    'd.md': 'Solar panels on the roof produce electricity for the greenhouse.',
    'e.md': 'Les cordes de la guitare sont vendues séparément.',
    'f.md': '用苹果汁代替葡萄汁可以制作果冻。',
    'g.js': 'export function book_airline_ticket(passenger) {}',
    'h.js': 'export function compresser_image(photo) {}',
    'i.js': 'export function 计算矩形周长(长度, 宽度) {}',
  };
  const cases = examples.flatMap(([target, shape, source, ...queries], index) => {
    const kind = shape === 'symbol' ? 'declaration' : 'section';
    const path = `entry-${index}.${kind === 'declaration' ? 'js' : 'md'}`;
    files[path] = kind === 'declaration' ? `export function ${source} {}` : source;
    return languages.map((language, i) => ({
      path, shape, kind, query: queries[i]!, direction: `${language}-${target}`,
    } as const));
  });
  return { files, cases };
}
