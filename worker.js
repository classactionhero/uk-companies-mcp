// uk-companies-mcp — UK Companies House MCP server (shared chassis v1).
//
// Model Context Protocol server over Streamable HTTP (JSON-RPC 2.0),
// implemented with no dependencies so it runs as a plain Cloudflare
// Worker module. Chassis forked from granary-mcp / cah-mcp (the proven
// fleet pattern), with the milk-program Lane 2 key funnel built in.
//
// Routes:
//   POST / or /mcp                  MCP JSON-RPC endpoint
//   GET  / or /mcp                  JSON index (with live data block)
//   GET  /health                    liveness
//   GET  /llms.txt                  plain-text server summary for agents
//   GET  /privacy                   privacy policy (markdown)
//   GET  /trust                     trust page (live data + golden sample)
//   GET  /server-card, /mcp/server-card
//                                   SEP-2127 MCP Server Card
//   GET  /.well-known/ai-catalog.json
//                                   AI Catalog entry pointing at the card
//   GET  /.well-known/glama.json   Glama ownership file
//   GET  /admin/tool-stats         ToolStats DO read (X-Admin-Secret)
//
// KEY FUNNEL (fleet-shared): every tools/call resolves an optional
// Bearer key against the shared fleet key store (the cah-api-tiers
// worker's GET /v1/usage on its workers.dev host; a Worker fetching
// another Worker's custom domain on the same zone does not reliably
// reach it, verified 2026-12-12). Any verified tier, free included,
// makes the caller keyed. Invalid or unreachable store = anonymous,
// fail soft, never an outage. Daily caps on tools/call ONLY:
// anonymous 25 per IP per PT day, keyed 1,000 per key-hash per PT day
// (SHA-256 prefix; the raw key is never stored or logged). Buckets are
// per-isolate in-memory: a funnel nudge, not a hard billing gate.
// initialize / tools/list / ping are never capped.
//
// Every data result carries the source line as a second text block.
// Error results carry NO structuredContent (an error payload cannot
// satisfy a tool's outputSchema; strict validators would reject the
// error itself). No em dashes in any user-facing string.

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]; // latest supported

// === SERVER CONFIG (per-server) =====================================
const SERVER_INFO = {
  name: "uk-companies",
  version: "1.0.0",
  title: "UK Companies House",
  websiteUrl: "https://find-and-update.company-information.service.gov.uk/",
};
const REGISTRY_NAME = "app.classactionhero/uk-companies";
const SOURCE = "Companies House (UK) bulk register, via UK Companies MCP";
const HUMAN_URL = "https://find-and-update.company-information.service.gov.uk/";
const MCP_ENDPOINT = "https://uk-companies-mcp.jzeichner.workers.dev/mcp";
const SOURCE_LINE = "Source: Companies House public register (bulk snapshot). Verify live: https://find-and-update.company-information.service.gov.uk/";
const INSTRUCTIONS = "UK company register: search companies by name, open one company for its profile and its active persons with significant control (PSCs), or trace the corporate control chain above a company to its ultimate controllers. Data is the official Companies House bulk snapshot; every result carries the snapshot date.";
const CARD_DESCRIPTION = "UK Companies House register: company search, profiles, active PSCs, and corporate control-chain tracing over the official bulk snapshot.";
// SEP-2127 (Final): the server card's description is capped at 100
// chars by the normative schema; this is the registry description.
const CARD_SHORT_DESCRIPTION = "UK Companies House register: company search, profiles, active PSCs and control-chain tracing.";
// === END SERVER CONFIG ==============================================

const KEY_VERIFY_URL = "https://cah-api-tiers.jzeichner.workers.dev/v1/usage";
const KEY_PREFIX = "cah_live_";
const KEY_SIGNUP_URL = "https://classactionhero.app/api/";
const FLEET_KEY_SENTENCE = "One free key, every Fleet server.";

// Golden sample for the trust page (config "golden" in the chassis
// pattern): executed live each time /trust is generated.
const GOLDEN = { tool: "search_companies", args: { query: "tesco", limit: 5 } };
// Receipts (chassis v1.2 module) are not enabled on this server.
const RECEIPTS_ENABLED = false;

// Per-server privacy page (the chassis "privacy" config, inlined:
// this worker predates the chassis build.py stamping step).
const PRIVACY = `# Privacy: UK Companies House MCP

Last updated December 29, 2026.

Operated by Class Action Hero. Contact: classactionherohq@proton.me
MCP endpoint: https://uk-companies-mcp.jzeichner.workers.dev/mcp
Registry name: app.classactionhero/uk-companies

## Cookies

**This server sets no cookies.** Cloudflare, which hosts the
server, may set cookies under its own policy.

## What the server receives when you call it

- **Tool-call arguments**: company name search queries and
  8-character company numbers. Queries run against this server's
  local copy of the Companies House bulk register; nothing you
  send is forwarded to Companies House.
- **Tool-call metadata**: per-tool and per-day call counts in
  aggregate (fleet ToolStats store, operator-only).
- **API key identifier, if you use a key.** Anonymous callers are
  limited to 25 tool calls per day per IP address. A free fleet API
  key raises the limit to 1,000 per day; send it as an
  Authorization: Bearer header. This server sees only a SHA-256
  hash prefix of the key; the raw key is never stored or logged
  by this server. Keys are issued at
  https://classactionhero.app/api/ .

## What the server does not do

No sale of data. No advertising or third-party trackers. The
register data served here is the public Companies House register,
published by the UK government; this server adds no personal data
of its own. Persons with significant control are named because
Companies House publishes them as part of the public register.

## Retention

Aggregate per-tool, per-day counts, and per-key-hash daily limit
counters. Deletion or correction requests:
classactionherohq@proton.me. Corrections to register records
belong to Companies House.

## What this server's tools access

search_companies, get_company, trace_control, registry_stats: all
read this server's local D1 copy of the Companies House bulk
snapshot (BasicCompanyData plus the PSC snapshot). No live calls
to Companies House are made when you call a tool.

## Data sources

Companies House public register (bulk snapshot). Verify live:
https://find-and-update.company-information.service.gov.uk/
`;
const DATA_TTL_MS = 15 * 60 * 1000; // in-isolate cache

function todayPT() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

const CODEMAPS = {"status": ["ADMINISTRATION ORDER", "ADMINISTRATIVE RECEIVER", "Active", "Active - Proposal to Strike off", "In Administration", "In Administration/Administrative Receiver", "In Administration/Receiver Manager", "Liquidation", "Live but Receiver Manager on at least one charge", "RECEIVER MANAGER / ADMINISTRATIVE RECEIVER", "RECEIVERSHIP", "VOLUNTARY ARRANGEMENT / ADMINISTRATIVE RECEIVER", "VOLUNTARY ARRANGEMENT / RECEIVER MANAGER", "Voluntary Arrangement"], "category": ["Charitable Incorporated Organisation", "Community Interest Company", "Converted/Closed", "Further Education and Sixth Form College Corps", "Industrial and Provident Society", "Investment Company with Variable Capital", "Investment Company with Variable Capital (Securities)", "Investment Company with Variable Capital(Umbrella)", "Limited Liability Partnership", "Limited Partnership", "Old Public Company", "Other Company Type", "Other company type", "Overseas Entity", "PRI/LBG/NSC (Private, Limited by guarantee, no share capital, use of 'Limited' exemption)", "PRI/LTD BY GUAR/NSC (Private, limited by guarantee, no share capital)", "PRIV LTD SECT. 30 (Private limited company, section 30 of the Companies Act)", "Private Limited Company", "Private Unlimited", "Private Unlimited Company", "Protected Cell Company", "Public Limited Company", "Registered Society", "Royal Charter Company", "Scottish Charitable Incorporated Organisation", "Scottish Partnership", "United Kingdom Economic Interest Grouping", "United Kingdom Societas"], "sic": {"0111": "Grow cereals & other crops", "01110": "Growing of cereals (except rice), leguminous crops and oil seeds", "0112": "Grow vegetables & nursery products", "01120": "Growing of rice", "01130": "Growing of vegetables and melons, roots and tubers", "01140": "Growing of sugar cane", "01150": "Growing of tobacco", "01160": "Growing of fibre crops", "01190": "Growing of other non-perennial crops", "01210": "Growing of grapes", "0122": "Farm sheep, goats, horses, etc.", "01220": "Growing of tropical and subtropical fruits", "0123": "Farming of swine", "01230": "Growing of citrus fruits", "0124": "Farming of poultry", "01240": "Growing of pome fruits and stone fruits", "0125": "Other farming of animals", "01250": "Growing of other tree and bush fruits and nuts", "01260": "Growing of oleaginous fruits", "01270": "Growing of beverage crops", "01280": "Growing of spices, aromatic, drug and pharmaceutical crops", "01290": "Growing of other perennial crops", "0130": "Crops combined with animals, mixed farms", "01300": "Plant propagation", "0141": "Agricultural service activities", "01410": "Raising of dairy cattle", "0142": "Animal husbandry services, not vets", "01420": "Raising of other cattle and buffaloes", "01430": "Raising of horses and other equines", "01440": "Raising of camels and camelids", "01450": "Raising of sheep and  goats", "01460": "Raising of swine/pigs", "01470": "Raising of poultry", "01490": "Raising of other animals", "0150": "Hunting and game rearing inc. services", "01500": "Mixed farming", "01610": "Support activities for crop production", "01621": "Farm animal boarding and care", "01629": "Support activities for animal production (other than farm animal boarding and care) n.e.c.", "01630": "Post-harvest crop activities", "01640": "Seed processing for propagation", "01700": "Hunting, trapping and related service activities", "0201": "Forestry & logging", "0202": "Forestry & logging related services", "02100": "Silviculture and other forestry activities", "02200": "Logging", "02300": "Gathering of wild growing non-wood products", "02400": "Support services to forestry", "03110": "Marine fishing", "03120": "Freshwater fishing", "03210": "Marine aquaculture", "03220": "Freshwater aquaculture", "0501": "Fishing", "0502": "Operation fish hatcheries & farms", "05101": "Deep coal mines", "05102": "Open cast coal working", "05200": "Mining of lignite", "06100": "Extraction of crude petroleum", "06200": "Extraction of natural gas", "07100": "Mining of iron ores", "07210": "Mining of uranium and thorium ores", "07290": "Mining of other non-ferrous metal ores", "08110": "Quarrying of ornamental and building stone, limestone, gypsum, chalk and slate", "08120": "Operation of gravel and sand pits; mining of clays and kaolin", "08910": "Mining of chemical and fertilizer minerals", "08920": "Extraction of peat", "08930": "Extraction of salt", "08990": "Other mining and quarrying n.e.c.", "09100": "Support activities for petroleum and natural gas extraction", "09900": "Support activities for other mining and quarrying", "1010": "Mining & agglomeration of hard coal", "10110": "Processing and preserving of meat", "10120": "Processing and preserving of poultry meat", "10130": "Production of meat and poultry meat products", "10200": "Processing and preserving of fish, crustaceans and molluscs", "10310": "Processing and preserving of potatoes", "10320": "Manufacture of fruit and vegetable juice", "10390": "Other processing and preserving of fruit and vegetables", "10410": "Manufacture of oils and fats", "10420": "Manufacture of margarine and similar edible fats", "10511": "Liquid milk and cream production", "10512": "Butter and cheese production", "10519": "Manufacture of other milk products", "10520": "Manufacture of ice cream", "10611": "Grain milling", "10612": "Manufacture of breakfast cereals and cereals-based food", "10620": "Manufacture of starches and starch products", "10710": "Manufacture of bread; manufacture of fresh pastry goods and cakes", "10720": "Manufacture of rusks and biscuits; manufacture of preserved pastry goods and cakes", "10730": "Manufacture of macaroni, noodles, couscous and similar farinaceous products", "10810": "Manufacture of sugar", "10821": "Manufacture of cocoa and chocolate confectionery", "10822": "Manufacture of sugar confectionery", "10831": "Tea processing", "10832": "Production of coffee and coffee substitutes", "10840": "Manufacture of condiments and seasonings", "10850": "Manufacture of prepared meals and dishes", "10860": "Manufacture of homogenized food preparations and dietetic food", "10890": "Manufacture of other food products n.e.c.", "10910": "Manufacture of prepared feeds for farm animals", "10920": "Manufacture of prepared pet foods", "11010": "Distilling, rectifying and blending of spirits", "11020": "Manufacture of wine from grape", "11030": "Manufacture of cider and other fruit wines", "11040": "Manufacture of other non-distilled fermented beverages", "11050": "Manufacture of beer", "11060": "Manufacture of malt", "11070": "Manufacture of soft drinks; production of mineral waters and other bottled waters", "1110": "Extraction petroleum & natural gas", "1120": "Services to oil and gas extraction", "12000": "Manufacture of tobacco products", "13100": "Preparation and spinning of textile fibres", "1320": "Mining non-ferrous metal ores", "13200": "Weaving of textiles", "13300": "Finishing of textiles", "13910": "Manufacture of knitted and crocheted fabrics", "13921": "Manufacture of soft furnishings", "13922": "manufacture of canvas goods, sacks, etc.", "13923": "manufacture of household textiles", "13931": "Manufacture of woven or tufted carpets and rugs", "13939": "Manufacture of other carpets and rugs", "13940": "Manufacture of cordage, rope, twine and netting", "13950": "Manufacture of non-wovens and articles made from non-wovens, except apparel", "13960": "Manufacture of other technical and industrial textiles", "13990": "Manufacture of other textiles n.e.c.", "1411": "Quarrying of stone for construction", "14110": "Manufacture of leather clothes", "14120": "Manufacture of workwear", "14131": "Manufacture of other men's outerwear", "14132": "Manufacture of other women's outerwear", "14141": "Manufacture of men's underwear", "14142": "Manufacture of women's underwear", "14190": "Manufacture of other wearing apparel and accessories n.e.c.", "14200": "Manufacture of articles of fur", "1421": "Operation of gravel and sand pits", "1422": "Mining of clays and kaolin", "14310": "Manufacture of knitted and crocheted hosiery", "14390": "Manufacture of other knitted and crocheted apparel", "1450": "Other mining and quarrying", "1511": "Production and preserving of meat", "15110": "Tanning and dressing of leather; dressing and dyeing of fur", "1512": "Production & preserve poultry meat", "15120": "Manufacture of luggage, handbags and the like, saddlery and harness", "1513": "Production meat & poultry products", "1520": "Process & preserve fish & products", "15200": "Manufacture of footwear", "1532": "Manufacture of fruit & vegetable juice", "1533": "Process etc. fruit, vegetables", "1541": "Manufacture of crude oils and fats", "1551": "Operation dairies & cheese making", "1552": "Manufacture of ice cream", "1571": "Manufacture of prepared farm animal feeds", "1581": "Manufacture of bread, fresh pastry & cakes", "1582": "Manufacture biscuits, preserved pastry etc.", "1583": "Manufacture of sugar", "1584": "Manufacture cocoa, chocolate, confectionery", "1589": "Manufacture of other food products", "1591": "Manufacture distilled potable alcoholic drinks", "1594": "Manufacture of cider & other fruit wines", "1596": "Manufacture of beer", "1598": "Produce mineral water, soft drinks", "16100": "Sawmilling and planing of wood", "16210": "Manufacture of veneer sheets and wood-based panels", "16220": "Manufacture of assembled parquet floors", "16230": "Manufacture of other builders' carpentry and joinery", "16240": "Manufacture of wooden containers", "16290": "Manufacture of other products of wood; manufacture of articles of cork, straw and plaiting materials", "1711": "Prepare & spin cotton-type fibres", "17110": "Manufacture of pulp", "1712": "Prepare & spin woollen-type fibres", "17120": "Manufacture of paper and paperboard", "1713": "Prepare & spin worsted-type fibres", "1717": "Preparation & spin of other textiles", "1721": "Cotton-type weaving", "17211": "Manufacture of corrugated paper and paperboard, sacks and bags", "17219": "Manufacture of other paper and paperboard containers", "1722": "Woollen-type weaving", "17220": "Manufacture of household and sanitary goods and of toilet requisites", "1723": "Worsted-type weaving", "17230": "Manufacture of paper stationery", "17240": "Manufacture of wallpaper", "1725": "Other textile weaving", "17290": "Manufacture of other articles of paper and paperboard n.e.c.", "1730": "Finishing of textiles", "1740": "Manufacture made-up textiles, not apparel", "1751": "Manufacture of carpets and rugs", "1752": "Manufacture cordage, rope, twine & netting", "1754": "Manufacture of other textiles", "1760": "Manufacture of knitted & crocheted fabrics", "1771": "Manufacture of knitted & crocheted hosiery", "18110": "Printing of newspapers", "18121": "Manufacture of printed labels", "18129": "Printing n.e.c.", "18130": "Pre-press and pre-media services", "18140": "Binding and related services", "18201": "Reproduction of sound recording", "18202": "Reproduction of video recording", "18203": "Reproduction of computer media", "1821": "Manufacture of workwear", "1822": "Manufacture of other outerwear", "1823": "Manufacture of underwear", "1824": "Manufacture other wearing apparel etc.", "1910": "Tanning and dressing of leather", "19100": "Manufacture of coke oven products", "1920": "Manufacture of luggage & the like, saddlery", "19201": "Mineral oil refining", "19209": "Other treatment of petroleum products (excluding petrochemicals manufacture)", "1930": "Manufacture of footwear", "2010": "Sawmill, plane, impregnation wood", "20110": "Manufacture of industrial gases", "20120": "Manufacture of dyes and pigments", "20130": "Manufacture of other inorganic basic chemicals", "20140": "Manufacture of other organic basic chemicals", "20150": "Manufacture of fertilizers and nitrogen compounds", "20160": "Manufacture of plastics in primary forms", "20170": "Manufacture of synthetic rubber in primary forms", "2020": "Manufacture of veneer sheets, plywood, etc.", "20200": "Manufacture of pesticides and other agrochemical products", "2030": "Manufacture builders' carpentry & joinery", "20301": "Manufacture of paints, varnishes and similar coatings, mastics and sealants", "20302": "Manufacture of printing ink", "2040": "Manufacture of wooden containers", "20411": "Manufacture of soap and detergents", "20412": "Manufacture of cleaning and polishing preparations", "20420": "Manufacture of perfumes and toilet preparations", "2051": "Manufacture of other products of wood", "20510": "Manufacture of explosives", "20520": "Manufacture of glues", "20530": "Manufacture of essential oils", "20590": "Manufacture of other chemical products n.e.c.", "20600": "Manufacture of man-made fibres", "21100": "Manufacture of basic pharmaceutical products", "2111": "Manufacture of pulp", "2112": "Manufacture of paper & paperboard", "21200": "Manufacture of pharmaceutical preparations", "2121": "Manufacture of cartons, boxes & cases of corrugated paper & paperboard", "2123": "Manufacture of paper stationery", "2124": "Manufacture of wallpaper", "2125": "Manufacture of paper & paperboard goods", "2211": "Publishing of books", "22110": "Manufacture of rubber tyres and tubes; retreading and rebuilding of rubber tyres", "2212": "Publishing of newspapers", "2213": "Publish journals & periodicals", "2214": "Publishing of sound recordings", "2215": "Other publishing", "22190": "Manufacture of other rubber products", "22210": "Manufacture of plastic plates, sheets, tubes and profiles", "2222": "Printing not elsewhere classified", "22220": "Manufacture of plastic packing goods", "2223": "Bookbinding and finishing", "22230": "Manufacture of builders  ware of plastic", "2224": "Pre-press activities", "2225": "Ancillary printing operations", "22290": "Manufacture of other plastic products", "2231": "Reproduction of sound recording", "2232": "Reproduction of video recording", "2233": "Reproduction of computer media", "2310": "Manufacture of coke oven products", "23110": "Manufacture of flat glass", "23120": "Shaping and processing of flat glass", "23130": "Manufacture of hollow glass", "23140": "Manufacture of glass fibres", "23190": "Manufacture and processing of other glass, including technical glassware", "2320": "Manufacture of refined petroleum products", "23200": "Manufacture of refractory products", "23310": "Manufacture of ceramic tiles and flags", "23320": "Manufacture of bricks, tiles and construction products, in baked clay", "23410": "Manufacture of ceramic household and ornamental articles", "23420": "Manufacture of ceramic sanitary fixtures", "23430": "Manufacture of ceramic insulators and insulating fittings", "23440": "Manufacture of other technical ceramic products", "23490": "Manufacture of other ceramic products n.e.c.", "23510": "Manufacture of cement", "23520": "Manufacture of lime and plaster", "23610": "Manufacture of concrete products for construction purposes", "23620": "Manufacture of plaster products for construction purposes", "23630": "Manufacture of ready-mixed concrete", "23640": "Manufacture of mortars", "23650": "Manufacture of fibre cement", "23690": "Manufacture of other articles of concrete, plaster and cement", "23700": "Cutting, shaping and finishing of stone", "23910": "Production of abrasive products", "23990": "Manufacture of other non-metallic mineral products n.e.c.", "24100": "Manufacture of basic iron and steel and of ferro-alloys", "2412": "Manufacture of dyes and pigments", "2413": "Manufacture other inorganic basic chemicals", "2414": "Manufacture other organic basic chemicals", "2415": "Manufacture fertilizers, nitrogen compounds", "2416": "Manufacture of plastics in primary forms", "24200": "Manufacture of tubes, pipes, hollow profiles and related fittings, of steel", "2430": "Manufacture of paints, print ink & mastics etc.", "24310": "Cold drawing of bars", "24320": "Cold rolling of narrow strip", "24330": "Cold forming or folding", "24340": "Cold drawing of wire", "2441": "Manufacture of basic pharmaceutical prods", "24410": "Precious metals production", "24420": "Aluminium production", "24430": "Lead, zinc and tin production", "24440": "Copper production", "24450": "Other non-ferrous metal production", "24460": "Processing of nuclear fuel", "2451": "Manufacture soap & detergents, polishes etc.", "24510": "Casting of iron", "2452": "Manufacture perfumes & toilet preparations", "24520": "Casting of steel", "24530": "Casting of light metals", "24540": "Casting of other non-ferrous metals", "2463": "Manufacture of essential oils", "2464": "Manufacture photograph chemical material", "2465": "Manufacture of prepared unrecorded media", "2466": "Manufacture of other chemical products", "2470": "Manufacture of man-made fibres", "25110": "Manufacture of metal structures and parts of structures", "25120": "Manufacture of doors and windows of metal", "2513": "Manufacture of other rubber products", "2521": "Manufacture of plastic plates, sheets, etc.", "25210": "Manufacture of central heating radiators and boilers", "2522": "Manufacture of plastic pack goods", "2523": "Manufacture of builders' ware of plastic", "2524": "Manufacture of other plastic products", "25290": "Manufacture of other tanks, reservoirs and containers of metal", "25300": "Manufacture of steam generators, except central heating hot water boilers", "25400": "Manufacture of weapons and ammunition", "25500": "Forging, pressing, stamping and roll-forming of metal; powder metallurgy", "25610": "Treatment and coating of metals", "25620": "Machining", "25710": "Manufacture of cutlery", "25720": "Manufacture of locks and hinges", "25730": "Manufacture of tools", "25910": "Manufacture of steel drums and similar containers", "25920": "Manufacture of light metal packaging", "25930": "Manufacture of wire products, chain and springs", "25940": "Manufacture of fasteners and screw machine products", "25990": "Manufacture of other fabricated metal products n.e.c.", "2611": "Manufacture of flat glass", "26110": "Manufacture of electronic components", "2612": "Shaping & process of flat glass", "26120": "Manufacture of loaded electronic boards", "2613": "Manufacture of hollow glass", "2614": "Manufacture of glass fibres", "2615": "Manufacture other glass inc. technical", "26200": "Manufacture of computers and peripheral equipment", "2621": "Manufacture of ceramic household etc. goods", "2622": "Manufacture of ceramic sanitary fixtures", "2625": "Manufacture of other ceramic products", "2626": "Manufacture of refractory ceramic products", "26301": "Manufacture of telegraph and telephone apparatus and equipment", "26309": "Manufacture of communication equipment other than telegraph, and telephone apparatus and equipment", "2640": "Manufacture of bricks, etc. in baked clay", "26400": "Manufacture of consumer electronics", "2651": "Manufacture of cement", "26511": "Manufacture of electronic measuring, testing etc. equipment, not for industrial process control", "26512": "Manufacture of electronic industrial process control equipment", "26513": "Manufacture of non-electronic measuring, testing etc. equipment, not for industrial process control", "26514": "Manufacture of non-electronic industrial process control equipment", "26520": "Manufacture of watches and clocks", "26600": "Manufacture of irradiation, electromedical and electrotherapeutic equipment", "2661": "Manufacture concrete goods for construction", "2664": "Manufacture of mortars", "2666": "Manufacture other articles of concrete, etc.", "2670": "Cutting, shaping & finish stone", "26701": "Manufacture of optical precision instruments", "26702": "Manufacture of photographic and cinematographic equipment", "26800": "Manufacture of magnetic and optical media", "2681": "Production of abrasive products", "2682": "Manufacture other non-metal mineral", "2710": "Manufacture of basic iron & steel & of Ferro-alloys", "27110": "Manufacture of electric motors, generators and transformers", "27120": "Manufacture of electricity distribution and control apparatus", "27200": "Manufacture of batteries and accumulators", "2721": "Manufacture of cast iron tubes", "2722": "Manufacture of steel tubes", "2731": "Cold drawing", "27310": "Manufacture of fibre optic cables", "2732": "Cold rolling of narrow strips", "27320": "Manufacture of other electronic and electric wires and cables", "2733": "Cold forming or folding", "27330": "Manufacture of wiring devices", "2734": "Wire drawing", "27400": "Manufacture of electric lighting equipment", "2741": "Precious metals production", "2742": "Aluminium production", "2744": "Copper production", "2745": "Other non-ferrous metal production", "2751": "Casting of iron", "27510": "Manufacture of electric domestic appliances", "2752": "Casting of steel", "27520": "Manufacture of non-electric domestic appliances", "2753": "Casting of light metals", "2754": "Casting of other non-ferrous metals", "27900": "Manufacture of other electrical equipment", "2811": "Manufacture metal structures & parts", "28110": "Manufacture of engines and turbines, except aircraft, vehicle and cycle engines", "2812": "Manufacture builders' carpentry of metal", "28120": "Manufacture of fluid power equipment", "28131": "Manufacture of pumps", "28132": "Manufacture of compressors", "28140": "Manufacture of taps and valves", "28150": "Manufacture of bearings, gears, gearing and driving elements", "2821": "Manufacture tanks, etc. & metal containers", "28210": "Manufacture of ovens, furnaces and furnace burners", "2822": "Manufacture central heating rads & boilers", "28220": "Manufacture of lifting and handling equipment", "28230": "Manufacture of office machinery and equipment (except computers and peripheral equipment)", "28240": "Manufacture of power-driven hand tools", "28250": "Manufacture of non-domestic cooling and ventilation equipment", "28290": "Manufacture of other general-purpose machinery n.e.c.", "28301": "Manufacture of agricultural tractors", "28302": "Manufacture of agricultural and forestry machinery other than tractors", "2840": "Forge press stamp & roll form metal", "28410": "Manufacture of metal forming machinery", "28490": "Manufacture of other machine tools", "2851": "Treatment and coat metals", "2852": "General mechanical engineering", "2861": "Manufacture of cutlery", "2862": "Manufacture of tools", "2871": "Manufacture steel drums, similar containers", "2872": "Manufacture of light metal packaging", "2873": "Manufacture of wire products", "2874": "Manufacture fasteners, screw, chains etc.", "2875": "Manufacture other fabricated metal products", "28910": "Manufacture of machinery for metallurgy", "28921": "Manufacture of machinery for mining", "28922": "Manufacture of earthmoving equipment", "28923": "Manufacture of equipment for concrete crushing and screening and roadworks", "28930": "Manufacture of machinery for food, beverage and tobacco processing", "28940": "Manufacture of machinery for textile, apparel and leather production", "28950": "Manufacture of machinery for paper and paperboard production", "28960": "Manufacture of plastics and rubber machinery", "28990": "Manufacture of other special-purpose machinery n.e.c.", "29100": "Manufacture of motor vehicles", "2911": "Manufacture engines, not aircraft, etc.", "2912": "Manufacture of pumps & compressors", "29201": "Manufacture of bodies (coachwork) for motor vehicles (except caravans)", "29202": "Manufacture of trailers and semi-trailers", "29203": "Manufacture of caravans", "2921": "Manufacture of furnaces & furnace burners", "2922": "Manufacture of lift & handling equipment", "2923": "Manufacture non-domestic ventilation", "2924": "Manufacture of other general machinery", "2931": "Manufacture of agricultural tractors", "29310": "Manufacture of electrical and electronic equipment for motor vehicles and their engines", "2932": "Manufacture other agric. & forestry machines", "29320": "Manufacture of other parts and accessories for motor vehicles", "2940": "Manufacture of machine tools", "2942": "Manufacture of metalworking tools", "2943": "Manufacture of other machine tools not elsewhere classified", "2952": "Manufacture machines for mining, quarry etc.", "2954": "Manufacture for textile, apparel & leather", "2955": "Manufacture machinery for paper & board", "2956": "Manufacture other special purpose machine", "2960": "Manufacture of weapons & ammunition", "2971": "Manufacture of electric domestic appliances", "3001": "Manufacture of office machinery", "3002": "Manufacture computers & process equipment", "30110": "Building of ships and floating structures", "30120": "Building of pleasure and sporting boats", "30200": "Manufacture of railway locomotives and rolling stock", "30300": "Manufacture of air and spacecraft and related machinery", "30400": "Manufacture of military fighting vehicles", "30910": "Manufacture of motorcycles", "30920": "Manufacture of bicycles and invalid carriages", "30990": "Manufacture of other transport equipment n.e.c.", "31010": "Manufacture of office and shop furniture", "31020": "Manufacture of kitchen furniture", "31030": "Manufacture of mattresses", "31090": "Manufacture of other furniture", "3110": "Manufacture electric motors, generators etc.", "3130": "Manufacture of insulated wire & cable", "3140": "Manufacture of accumulators, batteries etc.", "3150": "Manufacture lighting equipment & lamps", "3161": "Manufacture electric equipment, engines etc.", "3162": "Manufacture other electrical equipment", "3210": "Manufacture of electronic components", "32110": "Striking of coins", "32120": "Manufacture of jewellery and related articles", "32130": "Manufacture of imitation jewellery and related articles", "3220": "Manufacture TV transmitters, telephony etc.", "32200": "Manufacture of musical instruments", "3230": "Manufacture TV & radio, sound or video etc.", "32300": "Manufacture of sports goods", "32401": "Manufacture of professional and arcade games and toys", "32409": "Manufacture of other games and toys, n.e.c.", "32500": "Manufacture of medical and dental instruments and supplies", "32910": "Manufacture of brooms and brushes", "32990": "Other manufacturing n.e.c.", "3310": "Manufacture medical, orthopaedic etc. equipment", "33110": "Repair of fabricated metal products", "33120": "Repair of machinery", "33130": "Repair of electronic and optical equipment", "33140": "Repair of electrical equipment", "33150": "Repair and maintenance of ships and boats", "33160": "Repair and maintenance of aircraft and spacecraft", "33170": "Repair and maintenance of other transport equipment n.e.c.", "33190": "Repair of other equipment", "3320": "Manufacture instruments for measuring etc.", "33200": "Installation of industrial machinery and equipment", "3330": "Manufacture indust process control equipment", "3340": "Manufacture optical, photographic etc. equipment", "3410": "Manufacture of motor vehicles", "3420": "Manufacture motor vehicle bodies etc.", "3430": "Manufacture motor vehicle & engine parts", "3511": "Building and repairing of ships", "35110": "Production of electricity", "3512": "Build & repair pleasure & sport boats", "35120": "Transmission of electricity", "35130": "Distribution of electricity", "35140": "Trade of electricity", "3520": "Manufacture of railway locomotives & stock", "35210": "Manufacture of gas", "35220": "Distribution of gaseous fuels through mains", "35230": "Trade of gas through mains", "3530": "Manufacture of aircraft & spacecraft", "35300": "Steam and air conditioning supply", "3541": "Manufacture of motorcycles", "3542": "Manufacture of bicycles", "3550": "Manufacture other transport equipment", "36000": "Water collection, treatment and supply", "3611": "Manufacture of chairs and seats", "3612": "Manufacture other office & shop furniture", "3613": "Manufacture of other kitchen furniture", "3614": "Manufacture of other furniture", "3615": "Manufacture of mattresses", "3622": "Manufacture of jewellery & related", "3630": "Manufacture of musical instruments", "3640": "Manufacture of sports goods", "3650": "Manufacture of games and toys", "3663": "Other manufacturing", "37000": "Sewerage", "3710": "Recycling of metal waste and scrap", "3720": "Recycling non-metal waste & scrap", "38110": "Collection of non-hazardous waste", "38120": "Collection of hazardous waste", "38210": "Treatment and disposal of non-hazardous waste", "38220": "Treatment and disposal of hazardous waste", "38310": "Dismantling of wrecks", "38320": "Recovery of sorted materials", "39000": "Remediation activities and other waste management services", "4010": "Production", "4011": "Production of electricity", "4012": "Transmission of electricity", "4013": "Distribution & trade in electricity", "4020": "Mfr of gas; mains distribution", "4022": "Distribution & trade of gaseous fuels through mains", "4100": "Collection, purify etc. of water", "41100": "Development of building projects", "41201": "Construction of commercial buildings", "41202": "Construction of domestic buildings", "42110": "Construction of roads and motorways", "42120": "Construction of railways and underground railways", "42130": "Construction of bridges and tunnels", "42210": "Construction of utility projects for fluids", "42220": "Construction of utility projects for electricity and telecommunications", "42910": "Construction of water projects", "42990": "Construction of other civil engineering projects n.e.c.", "43110": "Demolition", "43120": "Site preparation", "43130": "Test drilling and boring", "43210": "Electrical installation", "43220": "Plumbing, heat and air-conditioning installation", "43290": "Other construction installation", "43310": "Plastering", "43320": "Joinery installation", "43330": "Floor and wall covering", "43341": "Painting", "43342": "Glazing", "43390": "Other building completion and finishing", "43910": "Roofing activities", "43991": "Scaffold erection", "43999": "Other specialised construction activities n.e.c.", "4511": "Demolition buildings; earth moving", "45111": "Sale of new cars and light motor vehicles", "45112": "Sale of used cars and light motor vehicles", "4512": "Test drilling and boring", "45190": "Sale of other motor vehicles", "45200": "Maintenance and repair of motor vehicles", "4521": "Gen construction & civil engineer", "4522": "Erection of roof covering & frames", "4523": "Construction roads, airfields etc.", "4524": "Construction of water projects", "4525": "Other special trades construction", "4531": "Installation electrical wiring etc.", "45310": "Wholesale trade of motor vehicle parts and accessories", "4532": "Insulation work activities", "45320": "Retail trade of motor vehicle parts and accessories", "4533": "Plumbing", "4534": "Other building installation", "45400": "Sale, maintenance and repair of motorcycles and related parts and accessories", "4541": "Plastering", "4542": "Joinery installation", "4543": "Floor and wall covering", "4544": "Painting and glazing", "4545": "Other building completion", "4550": "Rent construction equipment with operator", "46110": "Agents selling agricultural raw materials, livestock, textile raw materials and semi-finished goods", "46120": "Agents involved in the sale of fuels, ores, metals and industrial chemicals", "46130": "Agents involved in the sale of timber and building materials", "46140": "Agents involved in the sale of machinery, industrial equipment, ships and aircraft", "46150": "Agents involved in the sale of furniture, household goods, hardware and ironmongery", "46160": "Agents involved in the sale of textiles, clothing, fur, footwear and leather goods", "46170": "Agents involved in the sale of food, beverages and tobacco", "46180": "Agents specialized in the sale of other particular products", "46190": "Agents involved in the sale of a variety of goods", "46210": "Wholesale of grain, unmanufactured tobacco, seeds and animal feeds", "46220": "Wholesale of flowers and plants", "46230": "Wholesale of live animals", "46240": "Wholesale of hides, skins and leather", "46310": "Wholesale of fruit and vegetables", "46320": "Wholesale of meat and meat products", "46330": "Wholesale of dairy products, eggs and edible oils and fats", "46341": "Wholesale of fruit and vegetable juices, mineral water and soft drinks", "46342": "Wholesale of wine, beer, spirits and other alcoholic beverages", "46350": "Wholesale of tobacco products", "46360": "Wholesale of sugar and chocolate and sugar confectionery", "46370": "Wholesale of coffee, tea, cocoa and spices", "46380": "Wholesale of other food, including fish, crustaceans and molluscs", "46390": "Non-specialised wholesale of food, beverages and tobacco", "46410": "Wholesale of textiles", "46420": "Wholesale of clothing and footwear", "46431": "Wholesale of audio tapes, records, CDs and video tapes and the equipment on which these are played", "46439": "Wholesale of radio, television goods & electrical household appliances (other than records, tapes, CD's & video tapes and the equipment used for playing them)", "46440": "Wholesale of china and glassware and cleaning materials", "46450": "Wholesale of perfume and cosmetics", "46460": "Wholesale of pharmaceutical goods", "46470": "Wholesale of furniture, carpets and lighting equipment", "46480": "Wholesale of watches and jewellery", "46491": "Wholesale of musical instruments", "46499": "Wholesale of household goods (other than musical instruments) n.e.c.", "46510": "Wholesale of computers, computer peripheral equipment and software", "46520": "Wholesale of electronic and telecommunications equipment and parts", "46610": "Wholesale of agricultural machinery, equipment and supplies", "46620": "Wholesale of machine tools", "46630": "Wholesale of mining, construction and civil engineering machinery", "46640": "Wholesale of machinery for the textile industry and of sewing and knitting machines", "46650": "Wholesale of office furniture", "46660": "Wholesale of other office machinery and equipment", "46690": "Wholesale of other machinery and equipment", "46711": "Wholesale of petroleum and petroleum products", "46719": "Wholesale of other fuels and related products", "46720": "Wholesale of metals and metal ores", "46730": "Wholesale of wood, construction materials and sanitary equipment", "46740": "Wholesale of hardware, plumbing and heating equipment and supplies", "46750": "Wholesale of chemical products", "46760": "Wholesale of other intermediate products", "46770": "Wholesale of waste and scrap", "46900": "Non-specialised wholesale trade", "47110": "Retail sale in non-specialised stores with food, beverages or tobacco predominating", "47190": "Other retail sale in non-specialised stores", "47210": "Retail sale of fruit and vegetables in specialised stores", "47220": "Retail sale of meat and meat products in specialised stores", "47230": "Retail sale of fish, crustaceans and molluscs in specialised stores", "47240": "Retail sale of bread, cakes, flour confectionery and sugar confectionery in specialised stores", "47250": "Retail sale of beverages in specialised stores", "47260": "Retail sale of tobacco products in specialised stores", "47290": "Other retail sale of food in specialised stores", "47300": "Retail sale of automotive fuel in specialised stores", "47410": "Retail sale of computers, peripheral units and software in specialised stores", "47421": "Retail sale of mobile telephones", "47429": "Retail sale of telecommunications equipment other than mobile telephones", "47430": "Retail sale of audio and video equipment in specialised stores", "47510": "Retail sale of textiles in specialised stores", "47520": "Retail sale of hardware, paints and glass in specialised stores", "47530": "Retail sale of carpets, rugs, wall and floor coverings in specialised stores", "47540": "Retail sale of electrical household appliances in specialised stores", "47591": "Retail sale of musical instruments and scores", "47599": "Retail of furniture, lighting, and similar (not musical instruments or scores) in specialised store", "47610": "Retail sale of books in specialised stores", "47620": "Retail sale of newspapers and stationery in specialised stores", "47630": "Retail sale of music and video recordings in specialised stores", "47640": "Retail sale of sports goods, fishing gear, camping goods, boats and bicycles", "47650": "Retail sale of games and toys in specialised stores", "47710": "Retail sale of clothing in specialised stores", "47721": "Retail sale of footwear in specialised stores", "47722": "Retail sale of leather goods in specialised stores", "47730": "Dispensing chemist in specialised stores", "47741": "Retail sale of hearing aids", "47749": "Retail sale of medical and orthopaedic goods in specialised stores (not incl. hearing aids) n.e.c.", "47750": "Retail sale of cosmetic and toilet articles in specialised stores", "47760": "Retail sale of flowers, plants, seeds, fertilizers, pet animals and pet food in specialised stores", "47770": "Retail sale of watches and jewellery in specialised stores", "47781": "Retail sale in commercial art galleries", "47782": "Retail sale by opticians", "47789": "Other retail sale of new goods in specialised stores (not commercial art galleries and opticians)", "47791": "Retail sale of antiques including antique books in stores", "47799": "Retail sale of other second-hand goods in stores (not incl. antiques)", "47810": "Retail sale via stalls and markets of food, beverages and tobacco products", "47820": "Retail sale via stalls and markets of textiles, clothing and footwear", "47890": "Retail sale via stalls and markets of other goods", "47910": "Retail sale via mail order houses or via Internet", "47990": "Other retail sale not in stores, stalls or markets", "49100": "Passenger rail transport, interurban", "49200": "Freight rail transport", "49311": "Urban and suburban passenger railway transportation by underground, metro and similar systems", "49319": "Other urban, suburban or metropolitan passenger land transport (not underground, metro or similar)", "49320": "Taxi operation", "49390": "Other passenger land transport", "49410": "Freight transport by road", "49420": "Removal services", "49500": "Transport via pipeline", "5010": "Sale of motor vehicles", "50100": "Sea and coastal passenger water transport", "5020": "Maintenance & repair of motors", "50200": "Sea and coastal freight water transport", "5030": "Sale of motor vehicle parts etc.", "50300": "Inland passenger water transport", "5040": "Sale, repair etc. m'cycles & parts", "50400": "Inland freight water transport", "5050": "Retail sale of automotive fuel", "51101": "Scheduled passenger air transport", "51102": "Non-scheduled passenger air transport", "5111": "Agents agricultural & textile raw materials", "5112": "Agents in sale of fuels, ores, etc.", "5113": "Agents in building materials", "5114": "Agents in industrial equipment, etc.", "5115": "Agents in household goods, etc.", "5116": "Agents in textiles, footwear etc.", "5117": "Agents in food, drink & tobacco", "5118": "Agents in particular products", "5119": "Agents in sale of variety of goods", "5121": "Wholesale of grain, animal feeds", "51210": "Freight air transport", "5122": "Wholesale of flowers and plants", "51220": "Space transport", "5131": "Wholesale of fruit and vegetables", "5132": "Wholesale of meat and meat products", "5133": "Wholesale dairy products", "5134": "Wholesale of alcohol and other drinks", "5135": "Wholesale of tobacco products", "5136": "Wholesale sugar, chocolate etc.", "5138": "Wholesale other food inc fish, etc.", "5139": "Non-specialised wholesale food, etc.", "5141": "Wholesale of textiles", "5142": "Wholesale of clothing and footwear", "5143": "Wholesale electric household goods", "5144": "Wholesale of china, wallpaper etc.", "5145": "Wholesale of perfume and cosmetics", "5146": "Wholesale of pharmaceutical goods", "5147": "Wholesale of other household goods", "5151": "Wholesale fuels & related products", "5152": "Wholesale of metals and metal ores", "5153": "Wholesale wood, construction etc.", "5154": "Wholesale hardware, plumbing etc.", "5156": "Wholesale other intermediate goods", "5157": "Wholesale of waste and scrap", "5164": "Wholesale office machinery & equip", "5165": "Wholesale machines", "5170": "Other wholesale", "5181": "Wholesale of machine tools", "5182": "Wholesale of mining, construction & civil engineering machinery", "5184": "Wholesale of computers, computer peripheral equipment & software", "5185": "Wholesale of other office machinery & equipment", "5186": "Wholesale of other electronic parts & equipment", "5187": "Wholesale of other machinery for use in industry, trade & navigation", "5188": "Wholesale of agricultural machinery & accessories & implements, including tractors", "5190": "Other wholesale", "52101": "Operation of warehousing and storage facilities for water transport activities", "52102": "Operation of warehousing and storage facilities for air transport activities", "52103": "Operation of warehousing and storage facilities for land transport activities", "5211": "Retail in non-specialised stores holding an alcohol licence, with food, beverages or tobacco predominating, not elsewhere classified", "5212": "Other retail non-specialised stores", "5221": "Retail of fruit and vegetables", "52211": "Operation of rail freight terminals", "52212": "Operation of rail passenger facilities at railway stations", "52213": "Operation of bus and coach passenger facilities at bus and coach stations", "52219": "Other service activities incidental to land transportation, n.e.c.", "5222": "Retail of meat and meat products", "52220": "Service activities incidental to water transportation", "5223": "Retail of fish, crustaceans etc.", "52230": "Service activities incidental to air transportation", "5224": "Retail bread, cakes, confectionery", "52241": "Cargo handling for water transport activities", "52242": "Cargo handling for air transport activities", "52243": "Cargo handling for land transport activities", "5225": "Retail alcoholic & other beverages", "5226": "Retail sale of tobacco products", "5227": "Other retail food etc. specialised", "52290": "Other transportation support activities", "5231": "Dispensing chemists", "5232": "Retail medical & orthopaedic goods", "5233": "Retail cosmetic & toilet articles", "5241": "Retail sale of textiles", "5242": "Retail sale of clothing", "5243": "Retail of footwear & leather goods", "5244": "Retail furniture household etc", "5245": "Retail electric h'hold, etc. goods", "5246": "Retail hardware, paints & glass", "5247": "Retail books, newspapers etc.", "5248": "Other retail specialist stores", "5250": "Retail other secondhand goods", "5261": "Retail sale via mail order houses", "5263": "Other non-store retail sale", "5271": "Repair boots, shoes, leather goods", "5272": "Repair electrical household goods", "5274": "Repair not elsewhere classified", "53100": "Postal activities under universal service obligation", "53201": "Licensed carriers", "53202": "Unlicensed carrier", "5510": "Hotels & motels with or without restaurant", "55100": "Hotels and similar accommodation", "5511": "Hotels & motels", "55201": "Holiday centres and villages", "55202": "Youth hostels", "55209": "Other holiday and other collective accommodation", "5521": "Youth hostels and mountain refuges", "5522": "Camp sites, including caravan sites", "5523": "Other provision of lodgings", "5530": "Restaurants", "55300": "Recreational vehicle parks, trailer parks and camping grounds", "5540": "Bars", "5551": "Canteens", "5552": "Catering", "55900": "Other accommodation", "56101": "Licensed restaurants", "56102": "Unlicensed restaurants and cafes", "56103": "Take-away food shops and mobile food stands", "56210": "Event catering activities", "56290": "Other food services", "56301": "Licensed clubs", "56302": "Public houses and bars", "58110": "Book publishing", "58120": "Publishing of directories and mailing lists", "58130": "Publishing of newspapers", "58141": "Publishing of learned journals", "58142": "Publishing of  consumer and business journals and periodicals", "58190": "Other publishing activities", "58210": "Publishing of computer games", "58290": "Other software publishing", "59111": "Motion picture production activities", "59112": "Video production activities", "59113": "Television programme production activities", "59120": "Motion picture, video and television programme post-production activities", "59131": "Motion picture distribution activities", "59132": "Video distribution activities", "59133": "Television programme distribution activities", "59140": "Motion picture projection activities", "59200": "Sound recording and music publishing activities", "6010": "Transport via railways", "60100": "Radio broadcasting", "60200": "Television programming and broadcasting activities", "6021": "Other scheduled passenger land transport", "6022": "Taxi operation", "6023": "Other passenger land transport", "6024": "Freight transport by road", "6110": "Sea and coastal water transport", "61100": "Wired telecommunications activities", "6120": "Inland water transport", "61200": "Wireless telecommunications activities", "61300": "Satellite telecommunications activities", "61900": "Other telecommunications activities", "62011": "Ready-made interactive leisure and entertainment software development", "62012": "Business and domestic software development", "62020": "Information technology consultancy activities", "62030": "Computer facilities management activities", "62090": "Other information technology service activities", "6210": "Scheduled air transport", "6220": "Non-scheduled air transport", "6311": "Cargo handling", "63110": "Data processing, hosting and related activities", "6312": "Storage & warehousing", "63120": "Web portals", "6321": "Other supporting land transport", "6322": "Other supporting water transport", "6323": "Other supporting air transport", "6330": "Travel agencies etc; tourist", "6340": "Other transport agencies", "63910": "News agency activities", "63990": "Other information service activities n.e.c.", "6411": "National post activities", "64110": "Central banking", "6412": "Courier other than national post", "64191": "Banks", "64192": "Building societies", "6420": "Telecommunications", "64201": "Activities of agricultural holding companies", "64202": "Activities of production holding companies", "64203": "Activities of construction holding companies", "64204": "Activities of distribution holding companies", "64205": "Activities of financial services holding companies", "64209": "Activities of other holding companies n.e.c.", "64301": "Activities of investment trusts", "64302": "Activities of unit trusts", "64303": "Activities of venture and development capital companies", "64304": "Activities of open-ended investment companies", "64305": "Activities of property unit trusts", "64306": "Activities of real estate investment trusts", "64910": "Financial leasing", "64921": "Credit granting by non-deposit taking finance houses and other specialist consumer credit grantors", "64922": "Activities of mortgage finance companies", "64929": "Other credit granting n.e.c.", "64991": "Security dealing on own account", "64992": "Factoring", "64999": "Financial intermediation not elsewhere classified", "6511": "Central banking", "65110": "Life insurance", "6512": "Other monetary intermediation", "65120": "Non-life insurance", "65201": "Life reinsurance", "65202": "Non-life reinsurance", "6521": "Financial leasing", "6522": "Other credit granting", "6523": "Other financial intermediation", "65300": "Pension funding", "6601": "Life insurance/reinsurance", "6603": "Non-life insurance/reinsurance", "66110": "Administration of financial markets", "66120": "Security and commodity contracts dealing activities", "66190": "Activities auxiliary to financial intermediation n.e.c.", "66210": "Risk and damage evaluation", "66220": "Activities of insurance agents and brokers", "66290": "Other activities auxiliary to insurance and pension funding", "66300": "Fund management activities", "6711": "Administration of financial markets", "6712": "Security broking & fund management", "6713": "Auxiliary financial intermed", "6720": "Auxiliary insurance & pension fund", "68100": "Buying and selling of own real estate", "68201": "Renting and operating of Housing Association real estate", "68202": "Letting and operating of conference and exhibition centres", "68209": "Other letting and operating of own or leased real estate", "68310": "Real estate agencies", "68320": "Management of real estate on a fee or contract basis", "69101": "Barristers at law", "69102": "Solicitors", "69109": "Activities of patent and copyright agents; other legal activities n.e.c.", "69201": "Accounting and auditing activities", "69202": "Bookkeeping activities", "69203": "Tax consultancy", "70100": "Activities of head offices", "7011": "Development & sell real estate", "7012": "Buying & sell own real estate", "7020": "Letting of own property", "70210": "Public relations and communications activities", "70221": "Financial management", "70229": "Management consultancy activities other than financial management", "7031": "Real estate agencies", "7032": "Manage real estate, fee or contract", "7110": "Renting of automobiles", "71111": "Architectural activities", "71112": "Urban planning and landscape architectural activities", "71121": "Engineering design activities for industrial process and production", "71122": "Engineering related scientific and technical consulting activities", "71129": "Other engineering activities", "71200": "Technical testing and analysis", "7122": "Rent water transport equipment", "7131": "Rent agricultural machinery & equip", "7132": "Rent civil engineering machinery", "7133": "Rent office machinery inc computers", "7134": "Rent other machinery & equip", "7140": "Rent personal & household goods", "7210": "Hardware consultancy", "72110": "Research and experimental development on biotechnology", "72190": "Other research and experimental development on natural sciences and engineering", "7220": "Software consultancy and supply", "72200": "Research and experimental development on social sciences and humanities", "7221": "Software publishing", "7222": "Other software consultancy and supply", "7230": "Data processing", "7240": "Data base activities", "7250": "Maintenance office & computing mach", "7260": "Other computer related activities", "7310": "R & d on nat sciences & engineering", "73110": "Advertising agencies", "73120": "Media representation services", "7320": "R & d on soc sciences & humanities", "73200": "Market research and public opinion polling", "74100": "specialised design activities", "7411": "Legal activities", "7412": "Accounting, auditing; tax consult", "7413": "Market research, opinion polling", "7414": "Business & management consultancy", "7415": "Holding Companies including Head Offices", "7420": "Architectural, technical consult", "74201": "Portrait photographic activities", "74202": "Other specialist photography", "74203": "Film processing", "74209": "Photographic activities not elsewhere classified", "7430": "Technical testing and analysis", "74300": "Translation and interpretation activities", "7440": "Advertising", "7450": "Labour recruitment", "7460": "Investigation & security", "7470": "Other cleaning activities", "7481": "Portrait photographic activities, other specialist photography, film processing", "7482": "Packaging activities", "7483": "Secretarial & translation", "7484": "Other business activities", "7485": "Secretarial & translation services", "7486": "Call centre activities", "7487": "Other business activities", "74901": "Environmental consulting activities", "74902": "Quantity surveying activities", "74909": "Other professional, scientific and technical activities n.e.c.", "7499": "Non-trading company", "74990": "Non-trading company", "75000": "Veterinary activities", "7511": "General (overall) public service", "7512": "Regulation health, education, etc.", "7514": "Support services for government", "7523": "Justice and judicial activities", "7524": "Public security, law & order", "7525": "Fire service activities", "77110": "Renting and leasing of cars and light motor vehicles", "77120": "Renting and leasing of trucks and other heavy vehicles", "77210": "Renting and leasing of recreational and sports goods", "77220": "Renting of video tapes and disks", "77291": "Renting and leasing of media entertainment equipment", "77299": "Renting and leasing of other personal and household goods", "77310": "Renting and leasing of agricultural machinery and equipment", "77320": "Renting and leasing of construction and civil engineering machinery and equipment", "77330": "Renting and leasing of office machinery and equipment (including computers)", "77341": "Renting and leasing of passenger water transport equipment", "77342": "Renting and leasing of freight water transport equipment", "77351": "Renting and leasing of air passenger transport equipment", "77352": "Renting and leasing of freight air transport equipment", "77390": "Renting and leasing of other machinery, equipment and tangible goods n.e.c.", "77400": "Leasing of intellectual property and similar products, except copyright works", "78101": "Motion picture, television and other theatrical casting activities", "78109": "Other activities of employment placement agencies", "78200": "Temporary employment agency activities", "78300": "Human resources provision and management of human resources functions", "79110": "Travel agency activities", "79120": "Tour operator activities", "79901": "Activities of tourist guides", "79909": "Other reservation service activities n.e.c.", "8010": "Primary education", "80100": "Private security activities", "80200": "Security systems service activities", "8021": "General secondary education", "8022": "Technical & vocational secondary", "8030": "Higher education", "80300": "Investigation activities", "8041": "Driving school activities", "8042": "Adult and other education", "81100": "Combined facilities support activities", "81210": "General cleaning of buildings", "81221": "Window cleaning services", "81222": "Specialised cleaning services", "81223": "Furnace and chimney cleaning services", "81229": "Other building and industrial cleaning activities", "81291": "Disinfecting and exterminating services", "81299": "Other cleaning services", "81300": "Landscape service activities", "82110": "Combined office administrative service activities", "82190": "Photocopying, document preparation and other specialised office support activities", "82200": "Activities of call centres", "82301": "Activities of exhibition and fair organisers", "82302": "Activities of conference organisers", "82911": "Activities of collection agencies", "82912": "Activities of credit bureaus", "82920": "Packaging activities", "82990": "Other business support service activities n.e.c.", "84110": "General public administration activities", "84120": "Regulation of health care, education, cultural and other social services, not incl. social security", "84130": "Regulation of and contribution to more efficient operation of businesses", "84210": "Foreign affairs", "84220": "Defence activities", "84230": "Justice and judicial activities", "84240": "Public order and safety activities", "84250": "Fire service activities", "84300": "Compulsory social security activities", "85100": "Pre-primary education", "8511": "Hospital activities", "8512": "Medical practice activities", "8513": "Dental practice activities", "8514": "Other human health activities", "85200": "Primary education", "8531": "Social work with accommodation", "85310": "General secondary education", "8532": "Social work without accommodation", "85320": "Technical and vocational secondary education", "85410": "Post-secondary non-tertiary education", "85421": "First-degree level higher education", "85422": "Post-graduate level higher education", "85510": "Sports and recreation education", "85520": "Cultural education", "85530": "Driving school activities", "85590": "Other education n.e.c.", "85600": "Educational support services", "86101": "Hospital activities", "86102": "Medical nursing home activities", "86210": "General medical practice activities", "86220": "Specialists medical practice activities", "86230": "Dental practice activities", "86900": "Other human health activities", "87100": "Residential nursing care facilities", "87200": "Residential care activities for learning difficulties, mental health and substance abuse", "87300": "Residential care activities for the elderly and disabled", "87900": "Other residential care activities n.e.c.", "88100": "Social work activities without accommodation for the elderly and disabled", "88910": "Child day-care activities", "88990": "Other social work activities without accommodation n.e.c.", "9000": "Refuse disposal", "90010": "Performing arts", "9002": "Collection and treatment of other waste", "90020": "Support activities to performing arts", "9003": "Sanitation remediation and similar activities", "90030": "Artistic creation", "90040": "Operation of arts facilities", "91011": "Library activities", "91012": "Archives activities", "91020": "Museums activities", "91030": "Operation of historical sites and buildings and similar visitor attractions", "91040": "Botanical and zoological gardens and nature reserves activities", "9111": "Business & employers organisations", "9112": "Professional organisations", "9120": "Trade unions", "9131": "Religious organisations", "9133": "Other membership organisations", "92000": "Gambling and betting activities", "9211": "Motion picture and video production", "9212": "Motion picture & video distribution", "9213": "Motion picture projection", "9220": "Radio and television activities", "9231": "Artistic & literary creation etc", "9232": "Operation of arts facilities", "9233": "Fair and amusement park activities", "9234": "Other entertainment activities", "9251": "Library and archives activities", "9261": "Operate sports arenas & stadiums", "9262": "Other sporting activities", "9271": "Gambling and betting activities", "9272": "Other recreational activities nec", "9301": "Wash & dry clean textile & fur", "9302": "Hairdressing & other beauty treatment", "9303": "Funeral and related activities", "9304": "Physical well-being activities", "9305": "Other service activities n.e.c.", "93110": "Operation of sports facilities", "93120": "Activities of sport clubs", "93130": "Fitness facilities", "93191": "Activities of racehorse owners", "93199": "Other sports activities", "93210": "Activities of amusement parks and theme parks", "93290": "Other amusement and recreation activities n.e.c.", "94110": "Activities of business and employers membership organizations", "94120": "Activities of professional membership organizations", "94200": "Activities of trade unions", "94910": "Activities of religious organizations", "94920": "Activities of political organizations", "94990": "Activities of other membership organizations n.e.c.", "9500": "Private households with employees", "95110": "Repair of computers and peripheral equipment", "95120": "Repair of communication equipment", "95210": "Repair of consumer electronics", "95220": "Repair of household appliances and home and garden equipment", "95230": "Repair of footwear and leather goods", "95240": "Repair of furniture and home furnishings", "95250": "Repair of watches, clocks and jewellery", "95290": "Repair of personal and household goods n.e.c.", "9600": "Undifferentiated goods producing activities of private households for own use", "96010": "Washing and (dry-)cleaning of textile and fur products", "96020": "Hairdressing and other beauty treatment", "96030": "Funeral and related activities", "96040": "Physical well-being activities", "96090": "Other service activities n.e.c.", "97000": "Activities of households as employers of domestic personnel", "9800": "Residents property management", "98000": "Residents property management", "98100": "Undifferentiated goods-producing activities of private households for own use", "98200": "Undifferentiated service-producing activities of private households for own use", "99000": "Activities of extraterritorial organizations and bodies", "9999": "Dormant company", "99999": "Dormant Company", "None Supplied": ""}, "kind": ["corporate-entity-beneficial-owner", "corporate-entity-person-with-significant-control", "exemptions", "individual-beneficial-owner", "individual-person-with-significant-control", "legal-person-beneficial-owner", "legal-person-person-with-significant-control", "persons-with-significant-control-statement", "super-secure-beneficial-owner", "super-secure-person-with-significant-control", "totals#persons-of-significant-control-snapshot"], "natures": ["ownership-of-shares-25-to-50-percent", "ownership-of-shares-25-to-50-percent-as-firm", "ownership-of-shares-25-to-50-percent-as-trust", "ownership-of-shares-50-to-75-percent", "ownership-of-shares-50-to-75-percent-as-firm", "ownership-of-shares-50-to-75-percent-as-trust", "ownership-of-shares-75-to-100-percent", "ownership-of-shares-75-to-100-percent-as-firm", "ownership-of-shares-75-to-100-percent-as-trust", "ownership-of-shares-more-than-25-percent-as-control-over-firm-registered-overseas-entity", "ownership-of-shares-more-than-25-percent-as-control-over-trust-registered-overseas-entity", "ownership-of-shares-more-than-25-percent-as-firm-registered-overseas-entity", "ownership-of-shares-more-than-25-percent-as-trust-registered-overseas-entity", "ownership-of-shares-more-than-25-percent-registered-overseas-entity", "part-right-to-share-surplus-assets-25-to-50-percent", "part-right-to-share-surplus-assets-25-to-50-percent-as-firm", "part-right-to-share-surplus-assets-25-to-50-percent-as-trust", "part-right-to-share-surplus-assets-50-to-75-percent", "part-right-to-share-surplus-assets-50-to-75-percent-as-firm", "part-right-to-share-surplus-assets-50-to-75-percent-as-trust", "part-right-to-share-surplus-assets-75-to-100-percent", "part-right-to-share-surplus-assets-75-to-100-percent-as-firm", "part-right-to-share-surplus-assets-75-to-100-percent-as-trust", "registered-owner-as-nominee-another-entity-england-wales-registered-overseas-entity", "registered-owner-as-nominee-another-entity-northern-ireland-registered-overseas-entity", "registered-owner-as-nominee-another-entity-scotland-registered-overseas-entity", "registered-owner-as-nominee-person-england-wales-registered-overseas-entity", "registered-owner-as-nominee-person-northern-ireland-registered-overseas-entity", "registered-owner-as-nominee-person-scotland-registered-overseas-entity", "right-to-appoint-and-remove-directors", "right-to-appoint-and-remove-directors-as-control-over-firm-registered-overseas-entity", "right-to-appoint-and-remove-directors-as-control-over-trust-registered-overseas-entity", "right-to-appoint-and-remove-directors-as-firm", "right-to-appoint-and-remove-directors-as-firm-registered-overseas-entity", "right-to-appoint-and-remove-directors-as-trust", "right-to-appoint-and-remove-directors-as-trust-registered-overseas-entity", "right-to-appoint-and-remove-directors-registered-overseas-entity", "right-to-appoint-and-remove-members-as-firm-limited-liability-partnership", "right-to-appoint-and-remove-members-as-trust-limited-liability-partnership", "right-to-appoint-and-remove-members-limited-liability-partnership", "right-to-appoint-and-remove-person", "right-to-appoint-and-remove-person-as-firm", "right-to-appoint-and-remove-person-as-trust", "right-to-share-surplus-assets-25-to-50-percent-as-firm-limited-liability-partnership", "right-to-share-surplus-assets-25-to-50-percent-as-trust-limited-liability-partnership", "right-to-share-surplus-assets-25-to-50-percent-limited-liability-partnership", "right-to-share-surplus-assets-50-to-75-percent-as-firm-limited-liability-partnership", "right-to-share-surplus-assets-50-to-75-percent-as-trust-limited-liability-partnership", "right-to-share-surplus-assets-50-to-75-percent-limited-liability-partnership", "right-to-share-surplus-assets-75-to-100-percent-as-firm-limited-liability-partnership", "right-to-share-surplus-assets-75-to-100-percent-as-trust-limited-liability-partnership", "right-to-share-surplus-assets-75-to-100-percent-limited-liability-partnership", "significant-influence-or-control", "significant-influence-or-control-as-control-over-firm-registered-overseas-entity", "significant-influence-or-control-as-control-over-trust-registered-overseas-entity", "significant-influence-or-control-as-firm", "significant-influence-or-control-as-firm-limited-liability-partnership", "significant-influence-or-control-as-firm-registered-overseas-entity", "significant-influence-or-control-as-trust", "significant-influence-or-control-as-trust-limited-liability-partnership", "significant-influence-or-control-as-trust-registered-overseas-entity", "significant-influence-or-control-limited-liability-partnership", "significant-influence-or-control-registered-overseas-entity", "voting-rights-25-to-50-percent", "voting-rights-25-to-50-percent-as-firm", "voting-rights-25-to-50-percent-as-firm-limited-liability-partnership", "voting-rights-25-to-50-percent-as-trust", "voting-rights-25-to-50-percent-as-trust-limited-liability-partnership", "voting-rights-25-to-50-percent-limited-liability-partnership", "voting-rights-50-to-75-percent", "voting-rights-50-to-75-percent-as-firm", "voting-rights-50-to-75-percent-as-firm-limited-liability-partnership", "voting-rights-50-to-75-percent-as-trust", "voting-rights-50-to-75-percent-as-trust-limited-liability-partnership", "voting-rights-50-to-75-percent-limited-liability-partnership", "voting-rights-75-to-100-percent", "voting-rights-75-to-100-percent-as-firm", "voting-rights-75-to-100-percent-as-firm-limited-liability-partnership", "voting-rights-75-to-100-percent-as-trust", "voting-rights-75-to-100-percent-as-trust-limited-liability-partnership", "voting-rights-75-to-100-percent-limited-liability-partnership", "voting-rights-more-than-25-percent-as-control-over-firm-registered-overseas-entity", "voting-rights-more-than-25-percent-as-control-over-trust-registered-overseas-entity", "voting-rights-more-than-25-percent-as-firm-registered-overseas-entity", "voting-rights-more-than-25-percent-as-trust-registered-overseas-entity", "voting-rights-more-than-25-percent-registered-overseas-entity"]};

// === DATA LAYER ======================================================
// Data lives in seven D1 databases (free tier caps one database at
// 500 MB, so the register is sharded by the first two characters of
// the company number, with slim code-mapped encodings):
//   companies -> bindings DB_C0 / DB_C1 / DB_C2
//   psc       -> bindings DB_P0 / DB_P1 / DB_P2 / DB_P3
// Routing is lexicographic on the 2-char prefix:
//   companies: <"12" C0 | "12".."16" C1 | >="17" C2
//   psc:       <"10" P0 | "10".."12" P1 | "13".."15" P2 | >="16" P3
// Baked from the official Companies House bulk snapshots by
// 01-uk-companies/load_shards.py. Every shard carries the same meta
// table (snapshot date + global totals); status, category, SIC,
// PSC kind and natures are integer codes decoded with CODEMAPS.

let metaCache = { at: 0, meta: null };

function companyDb(env, num) {
  const p = String(num || "").slice(0, 2);
  if (p < "12") return env.DB_C0;
  if (p < "17") return env.DB_C1;
  return env.DB_C2;
}

function companyDbs(env) {
  return [env.DB_C0, env.DB_C1, env.DB_C2];
}

function pscDb(env, num) {
  const p = String(num || "").slice(0, 2);
  if (p < "10") return env.DB_P0;
  if (p < "13") return env.DB_P1;
  if (p < "16") return env.DB_P2;
  return env.DB_P3;
}

async function loadData(env) {
  if (!env || !env.DB_C0) throw new Error("D1 bindings are not configured");
  const now = Date.now();
  if (metaCache.meta && now - metaCache.at < DATA_TTL_MS) {
    return { env, meta: metaCache.meta };
  }
  const rows = await env.DB_C0.prepare("SELECT key, value FROM meta").all();
  const meta = {};
  for (const r of rows.results || []) meta[r.key] = r.value;
  metaCache = { at: now, meta };
  return { env, meta };
}

function dataBlock(data) {
  const m = (data && data.meta) || {};
  return {
    source: "Companies House bulk snapshot (BasicCompanyData + PSC snapshot)",
    snapshot: m.snapshot || null,
    companies: m.companies ? Number(m.companies) : null,
    active_psc_records: m.psc_active ? Number(m.psc_active) : null,
    psc_statements: m.psc_statements ? Number(m.psc_statements) : null,
  };
}

async function dataBlockSafe(env) {
  try {
    return dataBlock(await loadData(env));
  } catch {
    return { source: "Companies House bulk snapshot", snapshot: null, companies: null };
  }
}

function normName(s) {
  return String(s || "").toUpperCase().replace(/[^A-Z0-9]+/g, "");
}

// Upper bound for a name_norm prefix range scan. name_norm uses the
// [A-Z0-9] alphabet only, so the successor of the prefix's last char
// is a strict bound for every string carrying the prefix. A range
// predicate (name_norm >= ? AND name_norm < ?) uses idx_companies_name
// in D1; the equivalent LIKE 'prefix%' gets a full-table SCAN plan
// there (measured 2026-12-30: one search read all ~5.7M company rows
// across the shards and three searches exhausted the account's daily
// free-tier D1 row-read quota). Never go back to LIKE for this.
function prefixUpper(q) {
  return q.slice(0, -1) + String.fromCharCode(q.charCodeAt(q.length - 1) + 1);
}

function shapeCompany(r) {
  if (!r) return null;
  return {
    company_number: r.num,
    name: r.name,
    status: r.status_c != null ? CODEMAPS.status[r.status_c] : null,
    category: r.category_c != null ? CODEMAPS.category[r.category_c] : null,
    incorporated: r.inc_date,
    dissolved: r.diss_date,
    town: r.town,
    postcode: r.postcode,
    sic: r.sic_c ? `${r.sic_c} - ${CODEMAPS.sic[r.sic_c] || ""}`.replace(/ - $/, "") : null,
    previous_names: r.prev_names ? JSON.parse(r.prev_names) : [],
  };
}

function shapePsc(r) {
  const kind = r.kind_c != null ? CODEMAPS.kind[r.kind_c] : null;
  return {
    kind,
    name: r.name,
    natures_of_control: String(r.natures || "")
      .split(",").filter((x) => x !== "")
      .map((i) => CODEMAPS.natures[Number(i)]),
    notified_on: r.notified_on,
    is_corporate: !!r.is_corporate,
    registration_number: r.reg_number || null,
  };
}

async function fetchCompany(data, num) {
  const db = companyDb(data.env, num);
  return db.prepare("SELECT * FROM companies WHERE num = ?").bind(num).first();
}

async function fetchPscs(data, num) {
  const db = pscDb(data.env, num);
  const rows = await db.prepare(
    "SELECT * FROM psc WHERE company_num = ? ORDER BY is_corporate DESC, name"
  ).bind(num).all();
  return rows.results || [];
}

async function findCompanyByName(data, nameNorm) {
  const per = await Promise.all(companyDbs(data.env).map((db) =>
    db.prepare(
      "SELECT * FROM companies WHERE name_norm = ? ORDER BY (status_c = ?) DESC, inc_date LIMIT 5"
    ).bind(nameNorm, CODEMAPS.status.indexOf("Active")).all()
      .then((r) => r.results || []).catch(() => [])
  ));
  const all = per.flat();
  all.sort((a, b) => {
    const aa = CODEMAPS.status[a.status_c] === "Active" ? 0 : 1;
    const bb = CODEMAPS.status[b.status_c] === "Active" ? 0 : 1;
    return aa - bb;
  });
  return all;
}
// === END DATA LAYER ==================================================

// ---------------------------------------------------------------------------
// Result envelope: payload as text block + structuredContent, source
// line as a second text block (first block stays plain JSON so
// existing parsers are unaffected).
// ---------------------------------------------------------------------------

function envelope(payload, data) {
  return {
    ...payload,
    source: SOURCE,
    data: dataBlock(data),
    version: todayPT(),
    generated_at: new Date().toISOString(),
  };
}

function dataResult(payload, data) {
  const full = envelope(payload, data);
  return {
    content: [
      { type: "text", text: JSON.stringify(full) },
      { type: "text", text: SOURCE_LINE },
    ],
    structuredContent: full,
  };
}

// Error results intentionally have no structuredContent (see header).
function toolError(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function envelopeSchema(props, required) {
  return {
    type: "object",
    properties: { ...props, source: { type: "string" } },
    required: [...(required || []), "source"],
    additionalProperties: true,
  };
}

// === TOOLS ===========================================================

const COMPANY_SCHEMA = {
  type: "object",
  properties: {
    company_number: { type: "string" },
    name: { type: "string" },
    status: { type: ["string", "null"] },
    category: { type: ["string", "null"] },
    incorporated: { type: ["string", "null"] },
    dissolved: { type: ["string", "null"] },
    town: { type: ["string", "null"] },
    postcode: { type: ["string", "null"] },
    sic: { type: ["string", "null"] },
    previous_names: { type: "array", items: { type: "string" } },
  },
  additionalProperties: true,
};

const PSC_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: ["string", "null"] },
    name: { type: ["string", "null"] },
    natures_of_control: { type: "array", items: { type: "string" } },
    notified_on: { type: ["string", "null"] },
    is_corporate: { type: "boolean" },
    registration_number: { type: ["string", "null"] },
  },
  additionalProperties: true,
};

const TOOLS = {
  search_companies: {
    example: "{\"query\": \"tesco\", \"limit\": 5}",
    title: "Search UK companies by name",
    description:
      "What is this UK company's registered number? Search the Companies House register by company name prefix (case and punctuation insensitive) and get matching companies with number, status, category, incorporation date, town, postcode, and primary SIC, shortest names first. Call this first to find the number get_company and trace_control need. Data is the register snapshot named in registry_stats.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 2, maxLength: 120, examples: ["tesco", "blue case"], description: "Company name or name prefix to search for." },
        status: { type: "string", maxLength: 60, examples: ["Active"], description: "Optional exact company status filter, e.g. Active or Dissolved." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 20, description: "Max results (default 20, max 50)." },
      },
      required: ["query"],
    },
    outputSchema: envelopeSchema({
      query: { type: "string" },
      returned: { type: "integer" },
      results: { type: "array", items: COMPANY_SCHEMA },
    }, ["returned", "results"]),
    annotations: READ_ONLY,
    async run(args, data) {
      const q = normName(args.query);
      if (q.length < 2) return toolError("query must contain at least 2 letters or digits");
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50);
      const status = String(args.status || "").trim();
      const statusC = status ? CODEMAPS.status.indexOf(status) : -1;
      if (status && statusC < 0) {
        return toolError(`unknown status '${status}'. Known statuses: ${CODEMAPS.status.join(", ")}`);
      }
      const upper = prefixUpper(q);
      const per = await Promise.all(companyDbs(data.env).map((db) => {
        const stmt = status
          ? db.prepare("SELECT * FROM companies WHERE name_norm >= ? AND name_norm < ? AND status_c = ? ORDER BY length(name_norm), name_norm LIMIT ?").bind(q, upper, statusC, limit)
          : db.prepare("SELECT * FROM companies WHERE name_norm >= ? AND name_norm < ? ORDER BY length(name_norm), name_norm LIMIT ?").bind(q, upper, limit);
        return stmt.all().then((r) => r.results || []).catch(() => []);
      }));
      const all = per.flat();
      all.sort((a, b) =>
        (a.name_norm.length - b.name_norm.length) ||
        (a.name_norm < b.name_norm ? -1 : 1));
      const results = all.slice(0, limit).map(shapeCompany);
      return dataResult({ query: args.query, status: status || null, returned: results.length, results }, data);
    },
  },

  get_company: {
    example: "{\"company_number\": \"00445790\"}",
    title: "Get one UK company with its controllers",
    description:
      "Who controls this UK company? Pass its 8-character company number and get the full registered profile (status, category, incorporation, address town and postcode, SIC, previous names) plus every active person with significant control (PSC) on file, each with their natures of control, and a control summary: how many PSCs, how many are companies rather than individuals, and any PSC statements such as 'no PSC' declarations. The ownership picture in one call, from the register snapshot named in registry_stats. If you do not have the company number, find it with search_companies. For the control chain resolved through corporate PSCs — who ultimately controls the company, not just the immediate PSC list — use trace_control.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        company_number: { type: "string", minLength: 8, maxLength: 8, examples: ["00445790"], description: "The 8-character Companies House company number, e.g. 00445790 for Tesco PLC." },
      },
      required: ["company_number"],
    },
    outputSchema: envelopeSchema({
      company: COMPANY_SCHEMA,
      controllers: { type: "array", items: PSC_SCHEMA },
      statements: { type: "array", items: { type: "string" } },
      control_summary: { type: "object", additionalProperties: true },
    }, ["company", "controllers", "control_summary"]),
    annotations: READ_ONLY,
    async run(args, data) {
      const num = String(args.company_number || "").toUpperCase().trim();
      if (!/^[0-9A-Z]{8}$/.test(num)) return toolError("company_number must be 8 letters or digits");
      const row = await fetchCompany(data, num);
      if (!row) return toolError(`no company found with number '${num}' in the ${data.meta.snapshot || "current"} snapshot`);
      const pscRows = await fetchPscs(data, num);
      const controllers = [];
      const statements = [];
      for (const r of pscRows) {
        const kind = r.kind_c != null ? CODEMAPS.kind[r.kind_c] : "";
        if (String(kind).includes("statement")) statements.push(kind);
        else controllers.push(shapePsc(r));
      }
      const corporates = controllers.filter((c) => c.is_corporate).length;
      return dataResult({
        company: shapeCompany(row),
        controllers,
        statements,
        control_summary: {
          active_psc_count: controllers.length,
          individuals: controllers.length - corporates,
          corporate_pscs: corporates,
          has_corporate_controller: corporates > 0,
          note: corporates > 0
            ? "At least one controller is itself a company: use trace_control to walk up to the ultimate controllers."
            : "All recorded controllers are individuals or statements; no corporate layer to trace.",
        },
      }, data);
    },
  },

  trace_control: {
    example: "{\"company_number\": \"00445790\", \"max_depth\": 3}",
    title: "Trace a UK company's control chain",
    description:
      "Who ultimately owns or controls this UK company? Walks the corporate control chain upward: for each corporate PSC (a controller that is itself a company), resolves it to its company number and repeats, up to max_depth levels. Resolution uses the registration number stated on the PSC record itself where present (about 9 in 10 corporate PSCs), otherwise an exact company-name match. Returns the chain as nodes and controller-to-company edges with natures of control, ending at the ultimate controllers (individuals, or companies that could not be resolved to a register entry — named as unresolved, never guessed).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        company_number: { type: "string", minLength: 8, maxLength: 8, examples: ["00445790"], description: "The 8-character company number to start from." },
        max_depth: { type: "integer", minimum: 1, maximum: 5, default: 3, description: "How many corporate layers to walk (default 3, max 5)." },
      },
      required: ["company_number"],
    },
    outputSchema: envelopeSchema({
      start: COMPANY_SCHEMA,
      nodes: { type: "array", items: { type: "object", additionalProperties: true } },
      edges: { type: "array", items: { type: "object", additionalProperties: true } },
      ultimate_controllers: { type: "array", items: { type: "object", additionalProperties: true } },
    }, ["start", "nodes", "edges", "ultimate_controllers"]),
    annotations: READ_ONLY,
    async run(args, data) {
      const num = String(args.company_number || "").toUpperCase().trim();
      if (!/^[0-9A-Z]{8}$/.test(num)) return toolError("company_number must be 8 letters or digits");
      const maxDepth = Math.min(Math.max(Number(args.max_depth) || 3, 1), 5);
      const startRow = await fetchCompany(data, num);
      if (!startRow) return toolError(`no company found with number '${num}' in the ${data.meta.snapshot || "current"} snapshot`);
      const nodes = new Map();
      const edges = [];
      const ultimate = [];
      const nodeFor = (r) => ({
        company_number: r.num, name: r.name,
        status: r.status_c != null ? CODEMAPS.status[r.status_c] : null,
        category: r.category_c != null ? CODEMAPS.category[r.category_c] : null,
      });
      nodes.set(num, nodeFor(startRow));
      let frontier = [num];
      const seen = new Set([num]);
      for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
        const next = [];
        for (const current of frontier) {
          if (nodes.size > 60) break;
          const rows = await fetchPscs(data, current);
          for (const r of rows) {
            const kind = r.kind_c != null ? CODEMAPS.kind[r.kind_c] : "";
            if (String(kind).includes("statement")) continue;
            const shaped = shapePsc(r);
            if (!r.is_corporate) {
              ultimate.push({ type: "individual", name: r.name, controls: current, natures_of_control: shaped.natures_of_control });
              continue;
            }
            let candidates = [];
            let resolvedBy = "name_match";
            const reg = String(r.reg_number || "").toUpperCase().replace(/[^0-9A-Z]/g, "");
            if (/^[0-9A-Z]{8}$/.test(reg)) {
              const hit = await fetchCompany(data, reg);
              if (hit) {
                candidates = [hit];
                resolvedBy = "registration_number";
              }
            }
            if (!candidates.length) {
              candidates = await findCompanyByName(data, normName(r.name));
            }
            if (!candidates.length) {
              ultimate.push({ type: "unresolved_company", name: r.name, controls: current, natures_of_control: shaped.natures_of_control, note: "No register entry with this exact name in the snapshot (may be foreign or renamed)." });
              continue;
            }
            const target = candidates[0];
            edges.push({
              controller: target.num, controller_name: target.name,
              controls: current, natures_of_control: shaped.natures_of_control,
              resolved_by: resolvedBy,
              ambiguous_name_match: resolvedBy === "name_match" && candidates.length > 1,
            });
            if (!seen.has(target.num)) {
              seen.add(target.num);
              nodes.set(target.num, nodeFor(target));
              next.push(target.num);
            }
          }
        }
        frontier = next;
      }
      const expanded = new Set(edges.map((e) => e.controls));
      for (const [n, node] of nodes) {
        if (n !== num && !expanded.has(n) && frontier.includes(n)) {
          ultimate.push({ type: "company_at_depth_limit", name: node.name, company_number: n, note: "Chain continues above max_depth." });
        }
      }
      return dataResult({
        start: shapeCompany(startRow),
        nodes: [...nodes.values()],
        edges,
        ultimate_controllers: ultimate,
      }, data);
    },
  },

  registry_stats: {
    example: "{}",
    title: "Register totals and snapshot freshness",
    description:
      "How current and how large is the UK register data behind this server? Returns the snapshot date, total companies, active PSC records, PSC statements on file, and the company count by status. Call this to state the data's age and size before relying on an ownership answer.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    outputSchema: envelopeSchema({
      snapshot: { type: ["string", "null"] },
      companies: { type: ["integer", "null"] },
      active_psc_records: { type: ["integer", "null"] },
      psc_statements: { type: ["integer", "null"] },
      by_status: { type: "object", additionalProperties: true },
    }, ["snapshot"]),
    annotations: READ_ONLY,
    async run(args, data) {
      let byStatus = {};
      try { byStatus = JSON.parse(data.meta.status_counts || "{}"); } catch { byStatus = {}; }
      return dataResult({
        snapshot: data.meta.snapshot || null,
        companies: data.meta.companies ? Number(data.meta.companies) : null,
        active_psc_records: data.meta.psc_active ? Number(data.meta.psc_active) : null,
        psc_statements: data.meta.psc_statements ? Number(data.meta.psc_statements) : null,
        by_status: byStatus,
      }, data);
    },
  },
};
// === END TOOLS =======================================================

// Lite tool set for the ?profile=lite surface (surface-pruning
// pass, 2026-12-30; same mechanism as fleet chassis v1.2.6):
// hero/verdict tools plus discovery. No profile requested = the
// full surface, byte-identical to before. tools/call for a tool
// outside the lite set answers -32602, the same shape as an
// unknown tool.
const LITE_TOOLS = ["search_companies", "get_company", "trace_control"];

function requestProfile(ctx) {
  if (!Array.isArray(LITE_TOOLS) || !LITE_TOOLS.length) return null;
  const req = ctx && ctx.request;
  if (!req) return null;
  try {
    if (new URL(req.url).searchParams.get("profile") === "lite") return "lite";
  } catch { /* fall through to the header check */ }
  const h = req.headers && req.headers.get("X-MCP-Profile");
  if (h && h.trim().toLowerCase() === "lite") return "lite";
  return null;
}

function liteAllows(ctx, name) {
  if (requestProfile(ctx) !== "lite") return true;
  return LITE_TOOLS.includes(name);
}

function toolList(profile) {
  return Object.entries(TOOLS)
    .filter(([name]) => profile !== "lite" || !Array.isArray(LITE_TOOLS) || LITE_TOOLS.includes(name))
    .map(([name, t]) => {
    const entry = {
      name,
      title: t.title || name,
      description: t.example ? `${t.description} Example: ${t.example}.` : t.description,
      inputSchema: t.inputSchema,
    };
    if (t.outputSchema) entry.outputSchema = t.outputSchema;
    if (t.annotations) entry.annotations = { ...t.annotations, title: t.title || name };
    return entry;
  });
}

// ---------------------------------------------------------------------------
// JSON-RPC handling
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

// ---------------------------------------------------------------------------
// Key funnel (milk-program Lane 2 pattern)
// ---------------------------------------------------------------------------

// Fleet transport (Cloudflare 1042 fix, 2026-12-28; pattern from
// ~/workspace/mcp-fleet/chassis-1042-fix-2026-12-28/FIX.md): a
// Worker's global fetch() to any *.workers.dev URL returns error
// 1042, so fleet workers are reached through service bindings,
// which invoke the target Worker directly with no public HTTP hop.
// fleetFetch uses env[bindingName].fetch when the binding exists
// and falls back to a plain fetch otherwise (local tests, non-
// Worker contexts). The deploy metadata binds API_TIERS ->
// cah-api-tiers (deploy.json "services").
async function fleetFetch(env, bindingName, url, init) {
  const svc = env && env[bindingName];
  if (svc && typeof svc.fetch === "function") return svc.fetch(url, init);
  return fetch(url, init);
}

async function resolveKey(request, ctx) {
  if (!request) return null;
  const authz = request.headers.get("Authorization") || "";
  const m = authz.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  const key = m[1].trim();
  if (!key.startsWith(KEY_PREFIX)) return "invalid";
  if (ctx && ctx.authCache && ctx.authCache.has(key)) return ctx.authCache.get(key);
  let out = null;
  try {
    const res = await fleetFetch(ctx && ctx.env, "API_TIERS", KEY_VERIFY_URL, {
      headers: {
        Authorization: `Bearer ${key}`,
        "User-Agent": `${SERVER_INFO.name}-mcp/1.0 (${MCP_ENDPOINT})`,
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 200) {
      const body = await res.json().catch(() => null);
      if (body && typeof body.tier === "string") out = { tier: body.tier };
    } else if (res.status === 401 || res.status === 403) {
      out = "invalid";
    } else {
      out = "unreachable";
    }
  } catch {
    out = "unreachable"; // store unreachable: anonymous depth, never an outage
  }
  if (ctx && ctx.authCache) ctx.authCache.set(key, out);
  return out;
}

const ANON_DAILY_CAP = 25;
const KEYED_DAILY_CAP = 1000;
const capBuckets = new Map();

function capExceeded(bucketId, limit) {
  const day = todayPT();
  const id = day + "|" + bucketId;
  let b = capBuckets.get(id);
  if (!b) {
    if (capBuckets.size > 5000) {
      for (const k of capBuckets.keys()) {
        if (!k.startsWith(day + "|")) capBuckets.delete(k);
      }
    }
    b = { count: 0 };
    capBuckets.set(id, b);
  }
  b.count += 1;
  return b.count > limit;
}

function extractBearerKey(request) {
  if (!request) return null;
  const authz = request.headers.get("Authorization") || "";
  const m = authz.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

async function hashKey(key) {
  const buf = await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(key));
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

const ANON_CAP_MESSAGE =
  `Daily limit reached for anonymous MCP calls (${ANON_DAILY_CAP} per day). ` +
  "A free API key raises the limit to 1,000 calls per day and works across " +
  `the whole fleet: sign up with your email at ${KEY_SIGNUP_URL} and send ` +
  "the key as an Authorization: Bearer header with your MCP requests. " +
  SOURCE_LINE;

const KEYED_CAP_MESSAGE =
  `Daily limit reached for keyed MCP calls (${KEYED_DAILY_CAP} per day). ` +
  "Your API key has used its 1,000 MCP calls for today. " + SOURCE_LINE;

// Best-effort ToolStats fire-and-forget; a counting failure never
// affects the call.
function statsFire(env, ctx, path) {
  if (!env || !env.TOOL_STATS) return;
  try {
    const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
    const p = stub.fetch("https://tool-stats" + path).catch(() => {});
    if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(p);
  } catch { /* counting is best-effort */ }
}

const METHOD_BUCKETS = [
  "initialize", "tools/list", "tools/call", "ping",
  "resources/list", "resources/read", "prompts/list", "prompts/get",
  "notifications/initialized", "other",
];

// ---------------------------------------------------------------------------
// Tool-result cache (Cache API) + quota degradation (added 2026-12-30
// after search_companies' LIKE full scans exhausted the account's
// daily free-tier D1 row-read quota). The register behind this server
// is a dated bulk snapshot, so a cached result stays truthful: every
// payload already carries the snapshot date and its own generated_at.
// Fresh window: serve from cache without touching D1. Beyond it, try
// D1; if D1 refuses (quota), serve the stale copy instead of erroring,
// up to the hard window. Payloads are served byte-identical.
// ---------------------------------------------------------------------------
const RESULT_CACHE_SOFT_MS = 6 * 3600 * 1000;
const RESULT_CACHE_HARD_MS = 7 * 24 * 3600 * 1000;

function canonicalArgs(args) {
  if (args === null || typeof args !== "object") return JSON.stringify(args || {});
  if (Array.isArray(args)) return "[" + args.map(canonicalArgs).join(",") + "]";
  return "{" + Object.keys(args).sort()
    .map((k) => JSON.stringify(k) + ":" + canonicalArgs(args[k])).join(",") + "}";
}

async function resultCacheRequest(name, args) {
  const raw = name + "\n" + canonicalArgs(args || {});
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  const hex = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return new Request("https://result-cache.uk-companies-mcp.internal/v1/" +
    encodeURIComponent(name) + "/" + hex, { method: "GET" });
}

async function resultCacheGet(keyReq, maxAgeMs) {
  try {
    const hit = await caches.default.match(keyReq);
    if (!hit) return null;
    const at = Number(hit.headers.get("x-cached-at") || 0);
    if (!at || Date.now() - at > maxAgeMs) return null;
    return await hit.text();
  } catch { return null; }
}

function resultCachePut(keyReq, result, ctx) {
  try {
    const res = new Response(JSON.stringify(result), {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "max-age=604800",
        "x-cached-at": String(Date.now()),
      },
    });
    const p = caches.default.put(keyReq, res);
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
    else return p;
  } catch { /* cache is best-effort */ }
}

function isQuotaError(e) {
  return /D1_ERROR|row read limit|rows read limit/i.test(String((e && e.message) || e || ""));
}

export async function handleRpc(msg, env, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  if (method !== "tools/call") {
    const bucket = METHOD_BUCKETS.includes(method) ? method : "other";
    let path = "/count-method?method=" + encodeURIComponent(bucket);
    if (method === "initialize" && params && params.clientInfo &&
        typeof params.clientInfo.name === "string" && params.clientInfo.name) {
      path += "&client=" + encodeURIComponent(params.clientInfo.name.slice(0, 80));
    }
    statsFire(env, ctx, path);
  }

  switch (method) {
    case "initialize": {
      await agentObserveInitialize(env, ctx, params);
      // Honest versioning: negotiate to the client's version when
      // supported, else our latest supported. Never echo a version
      // this server does not implement.
      const requested = params && params.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
        data: await dataBlockSafe(env),
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      await agentObserveList(env, ctx);
      return rpcResult(id, { tools: toolList(requestProfile(ctx)) });
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) {
        statsFire(env, ctx, "/count-method?method=" + encodeURIComponent("tools/call"));
        await agentObserveCall(env, ctx, false);
        return rpcError(id, -32602, `unknown tool: ${name}`);
      }
      if (!liteAllows(ctx, name)) {
        statsFire(env, ctx, "/count-method?method=" + encodeURIComponent("tools/call"));
        await agentObserveCall(env, ctx, false);
        return rpcError(id, -32602, `tool ${name} is not served on the lite profile of this server; connect to the same endpoint without ?profile=lite for the full tool surface`);
      }
      // Funnel: resolve the caller's key (memoized per request). A
      // verified key of ANY tier makes the caller keyed. Invalid or
      // unreachable store = anonymous (fail soft, never an outage).
      const request = ctx && ctx.request;
      const auth = await resolveKey(request, ctx);
      const keyed = !!(auth && typeof auth === "object");
      const rawKey = keyed ? extractBearerKey(request) : null;
      statsFire(env, ctx, "/count?tool=" + encodeURIComponent(name));
      statsFire(env, ctx, "/count-method?method=" + encodeURIComponent("tools/call"));
      statsFire(env, ctx, "/count-auth?kind=" + (keyed ? "keyed" : "anonymous"));
      const ip = (request && request.headers.get("CF-Connecting-IP")) || "unknown";
      let capped = false;
      if (keyed && rawKey) {
        capped = capExceeded("key:" + (await hashKey(rawKey)), KEYED_DAILY_CAP);
      } else {
        capped = capExceeded("ip:" + ip, ANON_DAILY_CAP);
      }
      if (capped) {
        statsFire(env, ctx, "/count-cap");
        await agentObserveCall(env, ctx, false);
        return rpcResult(id, toolError(keyed ? KEYED_CAP_MESSAGE : ANON_CAP_MESSAGE));
      }
      const callCtx = {
        env,
        auth: keyed ? auth : null,
        authStatus: keyed ? "keyed:" + auth.tier
          : auth === "invalid" ? "invalid_key_ignored"
          : auth === "unreachable" ? "key_store_unreachable_anonymous"
          : "anonymous",
      };
      // Result cache: read-only tools only. A fresh hit skips D1
      // entirely; a stale hit is kept as the quota-degradation path.
      const cacheable = !!(tool.annotations && tool.annotations.readOnlyHint);
      let cacheReq = null;
      let staleBody = null;
      if (cacheable) {
        try {
          cacheReq = await resultCacheRequest(name, params.arguments || {});
          const freshBody = await resultCacheGet(cacheReq, RESULT_CACHE_SOFT_MS);
          if (freshBody) {
            await agentObserveCall(env, ctx, true);
            return rpcResult(id, JSON.parse(freshBody));
          }
          staleBody = await resultCacheGet(cacheReq, RESULT_CACHE_HARD_MS);
        } catch { cacheReq = null; staleBody = null; }
      }
      try {
        const data = await loadData(env);
        const result = await tool.run(params.arguments || {}, data, callCtx);
        await agentObserveCall(env, ctx, !result.isError);
        if (cacheReq && !result.isError) resultCachePut(cacheReq, result, ctx);
        return rpcResult(id, result);
      } catch (e) {
        if (staleBody) {
          // Quota or D1 trouble with a cached answer on hand: serve
          // the snapshot answer (its payload carries the snapshot
          // date + generated_at) instead of an error.
          await agentObserveCall(env, ctx, true);
          return rpcResult(id, JSON.parse(staleBody));
        }
        await agentObserveCall(env, ctx, false);
        if (isQuotaError(e)) {
          const snap = (metaCache && metaCache.meta && metaCache.meta.snapshot) || "2026-12-28";
          return rpcResult(id, toolError(
            "The register database has reached its daily read limit, so live " +
            "lookups are paused until the quota resets at 00:00 UTC. This " +
            "server answers from the Companies House bulk snapshot dated " +
            snap + "; results already cached by callers are unaffected. " +
            "Please retry after the reset."));
        }
        return rpcResult(id, toolError(`tool failed: ${e.message}`));
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Best-effort free-tier rate limit: per-IP fixed window, per isolate.
// ---------------------------------------------------------------------------

const RATE_LIMIT = 600; // requests per window per IP
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const b = rateBuckets.get(ip);
  if (!b || now - b.start > RATE_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    return false;
  }
  b.count += 1;
  return b.count > RATE_LIMIT;
}

// ---------------------------------------------------------------------------
// ToolStats Durable Object: per-tool counts plus per-day maps for
// methods, initialize clientInfo names, the keyed/anonymous split and
// cap hits (35-day rolling window). Plain class (no cloudflare:workers
// import) so this file stays dependency-free and node-importable.
// Read surface: GET /admin/tool-stats (X-Admin-Secret).
// ---------------------------------------------------------------------------

function pruneDays(map) {
  const keys = Object.keys(map).sort();
  while (keys.length > 35) delete map[keys.shift()];
  return map;
}


// ---------------------------------------------------------------------------
// Agent measurement (CTR program W1, 2026-12-30; spec in
// mcp-fleet/agent-ctr-2026-12-30/MEASUREMENT.md). Standalone-server
// splice of the fleet chassis v1.2.3 extension: initialize events
// carry a privacy-preserving agent fingerprint (SHA-256 over
// clientInfo name+version + protocolVersion + key-id-or-IP-/24; no
// raw IPs stored, ever), tools/list and tools/call events join to
// sessions (Mcp-Session-Id when the client sends one, else a hash
// of IP /24 + presented-key hash + user-agent), and
// GET /admin/tool-stats gains an `agents` block. Known
// crawler/inspector clients (fleet-health, ctr-program-probe,
// glama, registry, validator patterns) are bucketed `crawler` and
// excluded from the agent metrics. Recording is awaited (so a
// session's events land in order) but fail-silent: a measurement
// failure never changes a response.
// ---------------------------------------------------------------------------

const AGENT_CRAWLER_PATTERNS = [
  "fleet-health", "ctr-program-probe", "glama", "registry", "validator",
];

function agentIsCrawler(clientName, ua) {
  const n = String(clientName || "").toLowerCase();
  const u = String(ua || "").toLowerCase();
  return AGENT_CRAWLER_PATTERNS.some((p) => n.includes(p) || u.includes(p));
}

function ipPrefix(ip) {
  const s = String(ip || "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return s.split(".").slice(0, 3).join(".") + ".0/24";
  }
  if (s.includes(":")) return s.split(":").slice(0, 3).join(":") + "::/48";
  return "unknown";
}

async function agentSha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function agentEvent(env, payload) {
  if (!env || !env.TOOL_STATS) return;
  try {
    const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
    await stub.fetch("https://tool-stats/agent-event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch { /* measurement is best-effort; never affects the call */ }
}

// Hash of the fleet key as presented (no store verification): used
// only to keep a session's join key stable across its requests.
async function presentedKeyHash(request) {
  const raw = extractBearerKey(request);
  if (!raw || !raw.startsWith(KEY_PREFIX)) return null;
  return (await agentSha256Hex(raw)).slice(0, 32);
}

async function agentJoinKey(request, keyHash) {
  if (!request) return "f:unknown";
  const sid = request.headers.get("Mcp-Session-Id");
  if (sid) return "s:" + (await agentSha256Hex(sid)).slice(0, 32);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ua = request.headers.get("User-Agent") || "";
  const input = ipPrefix(ip) + "|" + (keyHash || "anon") + "|" + ua.slice(0, 120);
  return "f:" + (await agentSha256Hex(input)).slice(0, 32);
}

async function agentObserveInitialize(env, ctx, params) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    const ci = (params && params.clientInfo) || {};
    const name = typeof ci.name === "string" ? ci.name.slice(0, 80) : "";
    const version = typeof ci.version === "string" ? ci.version.slice(0, 40) : "";
    const proto = params && typeof params.protocolVersion === "string"
      ? params.protocolVersion : "";
    const auth = await resolveKey(request, ctx);
    const keyed = !!(auth && typeof auth === "object");
    const pkh = await presentedKeyHash(request);
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const identity = keyed && pkh ? "key:" + pkh : "ip:" + ipPrefix(ip);
    const fp = (await agentSha256Hex(
      [name, version, proto, identity].join("\n"))).slice(0, 32);
    await agentEvent(env, {
      type: "init", fp, family: name || "unknown", keyed,
      crawler: agentIsCrawler(name, request.headers.get("User-Agent")),
      join: await agentJoinKey(request, pkh),
    });
  } catch { /* best-effort */ }
}

async function agentObserveList(env, ctx) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, {
      type: "list",
      join: await agentJoinKey(request, await presentedKeyHash(request)),
    });
  } catch { /* best-effort */ }
}

async function agentObserveCall(env, ctx, ok) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, {
      type: "call", ok: !!ok,
      join: await agentJoinKey(request, await presentedKeyHash(request)),
    });
  } catch { /* best-effort */ }
}

// Agent-measurement day record (CTR program W1). fpSet holds the
// day's distinct agent fingerprints (capped at 500; beyond the cap
// the day reports fingerprint_cap: true and unique counts stop
// growing while event counts keep counting). families[fam] tracks
// initialize events, unique fingerprints, tools/list events and
// tools/call events attributed through the session join.
function emptyAgentDay() {
  return {
    init: 0, list: 0, firstCall: 0, repeatCall: 0, payoff: 0,
    keyedSessions: 0, crawlerInit: 0, fpSet: [], fpOverflow: false,
    families: {},
  };
}

function agentDayView(d, authBucket) {
  const fams = {};
  for (const [fam, fe] of Object.entries(d.families || {})) {
    fams[fam] = {
      initialize_events: fe.init || 0,
      unique_fingerprints: fe.uniq || 0,
      tools_list_events: fe.list || 0,
      tools_call_events: fe.calls || 0,
    };
  }
  const keyed = (authBucket && authBucket.tools_call_keyed) || 0;
  const anon = (authBucket && authBucket.tools_call_anonymous) || 0;
  return {
    initialize_events: d.init || 0,
    unique_fingerprints: (d.fpSet || []).length,
    fingerprint_cap: d.fpOverflow ? "500+" : null,
    tools_list_events: d.list || 0,
    first_call_sessions: d.firstCall || 0,
    repeat_call_sessions: d.repeatCall || 0,
    payoff_sessions: d.payoff || 0,
    keyed_sessions: d.keyedSessions || 0,
    keyed_share_calls: keyed + anon > 0
      ? Math.round((keyed / (keyed + anon)) * 1000) / 1000 : null,
    crawler_initialize_events: d.crawlerInit || 0,
    by_client_family: fams,
  };
}

export class ToolStats {
  constructor(state, env) {
    this.storage = state.storage;
  }

  async bumpDayMap(key, field) {
    const map = (await this.storage.get(key)) || {};
    const day = todayPT();
    const bucket = map[day] || {};
    bucket[field] = (bucket[field] || 0) + 1;
    map[day] = bucket;
    pruneDays(map);
    await this.storage.put(key, map);
    return bucket[field];
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/count") {
      const tool = String(url.searchParams.get("tool") || "unknown").slice(0, 80);
      const counts = (await this.storage.get("counts")) || {};
      counts[tool] = (counts[tool] || 0) + 1;
      const days = (await this.storage.get("days")) || {};
      const day = todayPT();
      const bucket = days[day] || {};
      bucket[tool] = (bucket[tool] || 0) + 1;
      days[day] = bucket;
      pruneDays(days);
      await this.storage.put("counts", counts);
      await this.storage.put("days", days);
      return Response.json({ ok: true, tool, total: counts[tool] });
    }
    if (url.pathname === "/count-method") {
      const raw = String(url.searchParams.get("method") || "other");
      const method = METHOD_BUCKETS.includes(raw) ? raw : "other";
      const total = await this.bumpDayMap("methodDays", method);
      const client = String(url.searchParams.get("client") || "").slice(0, 80);
      if (client) await this.bumpDayMap("clientDays", client);
      return Response.json({ ok: true, method, total });
    }
    if (url.pathname === "/count-auth") {
      const kind = url.searchParams.get("kind") === "keyed"
        ? "tools_call_keyed" : "tools_call_anonymous";
      const total = await this.bumpDayMap("authDays", kind);
      return Response.json({ ok: true, kind, total });
    }
    if (url.pathname === "/count-cap") {
      const total = await this.bumpDayMap("authDays", "cap_hits");
      return Response.json({ ok: true, kind: "cap_hits", total });
    }

    if (url.pathname === "/agent-event") {
      // Agent measurement (CTR program W1): initialize / tools/list
      // / tools/call session funnel. Sessions live for 2 hours in
      // `agentSessions` (the join window is 30 minutes; the extra
      // slack absorbs clock skew and slow clients) and are pruned
      // on every event. Crawler sessions are tracked so their
      // list/call events can be excluded, but they bump only
      // crawlerInit. A session record created by a list/call event
      // with no prior initialize is a stub (the client connected
      // before this code shipped, or never initialized); stubs
      // still count toward first/repeat/payoff when they qualify.
      let f;
      try { f = await request.json(); } catch { return Response.json({ ok: false }, { status: 400 }); }
      if (!f || !["init", "list", "call"].includes(f.type)) {
        return Response.json({ ok: false }, { status: 400 });
      }
      const day = todayPT();
      const now = Date.now();
      const agentDays = (await this.storage.get("agentDays")) || {};
      const d = agentDays[day] || emptyAgentDay();
      if (!Array.isArray(d.fpSet)) d.fpSet = [];
      if (!d.families || typeof d.families !== "object") d.families = {};
      const sessions = (await this.storage.get("agentSessions")) || {};
      for (const k of Object.keys(sessions)) {
        if (now - (sessions[k].t || 0) > 2 * 3600 * 1000) delete sessions[k];
      }
      const join = String(f.join || "").slice(0, 80);
      const getSess = () => {
        if (!join) return null;
        if (!sessions[join]) {
          sessions[join] = {
            t: now, listed: false, calls: 0, fc: false, rc: false,
            payoff: false, crawler: false, fam: null, stub: true,
          };
        }
        return sessions[join];
      };
      if (f.type === "init") {
        const s = getSess();
        if (s) {
          s.t = now; s.stub = false; s.crawler = !!f.crawler;
          s.fam = String(f.family || "unknown").slice(0, 80) || "unknown";
        }
        if (f.crawler) {
          d.crawlerInit += 1;
        } else {
          d.init += 1;
          const fam = String(f.family || "unknown").slice(0, 80) || "unknown";
          const fe = d.families[fam] ||
            (d.families[fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
          fe.init += 1;
          const fp = String(f.fp || "");
          if (fp && !d.fpSet.includes(fp)) {
            if (d.fpSet.length < 500) { d.fpSet.push(fp); fe.uniq += 1; }
            else d.fpOverflow = true;
          }
          if (f.keyed) d.keyedSessions += 1;
        }
      } else if (f.type === "list") {
        const s = getSess();
        if (s) {
          s.t = now; s.listed = true;
          if (!s.crawler) {
            d.list += 1;
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.list += 1;
            }
          }
        }
      } else if (f.type === "call") {
        const s = getSess();
        if (s) {
          s.t = now;
          if (!s.crawler) {
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.calls += 1;
            }
            if (s.calls === 0) {
              if (s.listed && !s.fc) { d.firstCall += 1; s.fc = true; }
              if (f.ok && !s.payoff) { d.payoff += 1; s.payoff = true; }
            } else if (s.calls === 1) {
              if (!s.rc) { d.repeatCall += 1; s.rc = true; }
              if (!s.payoff) { d.payoff += 1; s.payoff = true; }
            }
            s.calls += 1;
          }
        }
      }
      agentDays[day] = d;
      const akeys = Object.keys(agentDays).sort();
      while (akeys.length > 35) delete agentDays[akeys.shift()];
      await this.storage.put("agentDays", agentDays);
      await this.storage.put("agentSessions", sessions);
      return Response.json({ ok: true, type: f.type });
    }
    if (url.pathname === "/read") {
      const counts = (await this.storage.get("counts")) || {};
      const days = (await this.storage.get("days")) || {};
      const methodDays = (await this.storage.get("methodDays")) || {};
      const clientDays = (await this.storage.get("clientDays")) || {};
      const authDays = (await this.storage.get("authDays")) || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const agentDaysRaw = (await this.storage.get("agentDays")) || {};
      const agents = agentDayView(agentDaysRaw[todayPT()] || emptyAgentDay(),
        authDays[todayPT()] || {});
      const agentsDays = {};
      for (const [day, rec] of Object.entries(agentDaysRaw)) {
        agentsDays[day] = agentDayView(rec, authDays[day] || {});
      }
      return Response.json({ total, counts, days, methodDays, clientDays, authDays, agents, agentsDays });
    }
    return new Response("not found", { status: 404 });
  }
}

// ---------------------------------------------------------------------------
// Discovery documents (SEP-2127 server card + AI Catalog + llms.txt)
// ---------------------------------------------------------------------------

function serverCard() {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: REGISTRY_NAME,
    version: SERVER_INFO.version,
    title: SERVER_INFO.title,
    description: CARD_SHORT_DESCRIPTION,
    websiteUrl: SERVER_INFO.websiteUrl,
    remotes: [
      {
        type: "streamable-http",
        url: MCP_ENDPOINT,
        supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      },
    ],
  };
}

function aiCatalog() {
  return {
    specVersion: "1.0",
    entries: [
      {
        identifier: `urn:air:uk-companies-mcp.jzeichner.workers.dev:mcp:${SERVER_INFO.name}`,
        displayName: SERVER_INFO.title,
        type: "application/mcp-server-card+json",
        url: `https://${"uk-companies-mcp.jzeichner.workers.dev"}/server-card`,
      },
    ],
  };
}

function glamaJson() {
  return {
    $schema: "https://glama.ai/mcp/schemas/server.json",
    maintainers: ["ultimatejordan"],
  };
}

function llmsTxt() {
  const lines = [
    `# ${SERVER_INFO.title}`,
    "",
    CARD_DESCRIPTION,
    "",
    `MCP endpoint (Streamable HTTP, JSON-RPC 2.0): ${MCP_ENDPOINT}`,
    `Human page: ${HUMAN_URL}`,
    "",
    "## Tools",
    "",
  ];
  for (const [name, t] of Object.entries(TOOLS)) {
    lines.push(`- ${name}: ${t.title || name}. ${t.description}`);
  }
  lines.push(
    "",
    "## Access",
    "",
    `Anonymous callers get ${ANON_DAILY_CAP} tool calls per day. A free API ` +
    `key raises the limit to ${KEYED_DAILY_CAP} per day and works across the ` +
    `whole fleet: sign up at ${KEY_SIGNUP_URL} and send the key as an ` +
    "Authorization: Bearer header.",
    "",
    SOURCE_LINE,
    "",
  );
  return lines.join("\n");
}


// Search/answer-engine head layer (SEO pass 2026-12-30): task-
// language title + meta description + canonical + JSON-LD on the
// /trust page; worker-owned /robots.txt (Cloudflare content-
// signals preamble preserved verbatim + allow-all + sitemap),
// /sitemap.xml, and the /.well-known/mcp/server-card.json alias
// for this server's existing SEP-2127 card. Head layer only: no
// tool, price, cap or data behavior changed.
const SEO_TITLE = "Who ultimately owns or controls this UK company? — UK Companies House Register + PSC";
const SEO_DESCRIPTION = "Who controls this UK company? Search the Companies House register, get the full company profile with every active person with significant control, and trace the corporate control chain to the ultimate owners.";
const ROBOTS_PREAMBLE = `# As a condition of accessing this website, you agree to abide by the following
# content signals:

# (a)  If a content-signal = yes, you may collect content for the corresponding
#      use.
# (b)  If a content-signal = no, you may not collect content for the
#      corresponding use.
# (c)  If the website operator does not include a content signal for a
#      corresponding use, the website operator neither grants nor restricts
#      permission via content signal with respect to the corresponding use.

# The content signals and their meanings are:

# search:   building a search index and providing search results (e.g., returning
#           hyperlinks and short excerpts from your website's contents). Search does not
#           include providing AI-generated search summaries.
# ai-input: inputting content into one or more AI models (e.g., retrieval
#           augmented generation, grounding, or other real-time taking of content for
#           generative AI search answers).
# ai-train: training or fine-tuning AI models.

# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF
# RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN UNION DIRECTIVE 2019/790 ON COPYRIGHT
# AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.`;
function robotsTxt() {
  return ROBOTS_PREAMBLE +
    "\n\nUser-agent: *\nAllow: /\n\nSitemap: https://uk-companies-mcp.jzeichner.workers.dev/sitemap.xml\n";
}
function sitemapXml() {
  const paths = ["/", "/trust", "/llms.txt", "/server-card", "/privacy"];
  const rows = paths.map((x) =>
    `  <url><loc>https://uk-companies-mcp.jzeichner.workers.dev${x}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>\n`;
}
function trustJsonLd() {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SERVER_INFO.title,
    description: SEO_DESCRIPTION,
    url: "https://uk-companies-mcp.jzeichner.workers.dev/",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Any (MCP client)",
    publisher: {
      "@type": "Organization",
      name: "Class Action Hero",
      url: "https://classactionhero.app",
    },
  });
}
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// ---------------------------------------------------------------------------
// Trust page (GET /trust): everything on it is read or run at request
// time. The golden sample is the server's configured golden tool call
// (GOLDEN above), executed live for this page. Ported from the fleet
// chassis trustPage (v1.2.x); this worker is a chassis v1 fork, so
// the version line names the fork instead of a chassis version.
// ---------------------------------------------------------------------------

async function trustPage(env) {
  let data = null;
  try { data = await loadData(env); } catch { data = null; }
  let block = null;
  try { block = data ? dataBlock(data) : await dataBlockSafe(env); }
  catch { block = null; }

  const toolRows = Object.entries(TOOLS).map(([name, t]) => {
    const ex = t.example
      ? `<br>Example call: <code>${escHtml(name)} ${escHtml(t.example)}</code>`
      : "";
    return `<li><strong>${escHtml(name)}</strong>: ${escHtml(t.title || name)}.${ex}</li>`;
  }).join("\n");

  let goldenHtml = "<p>No golden sample is configured for this server.</p>";
  if (GOLDEN && GOLDEN.tool && TOOLS[GOLDEN.tool]) {
    try {
      const result = await TOOLS[GOLDEN.tool].run(
        GOLDEN.args || {}, data,
        { env, auth: null, authStatus: "trust_page_sample" });
      const blocks = (result && result.content) || [];
      const main = blocks[0] && blocks[0].text ? blocks[0].text : "";
      const src = blocks[1] && blocks[1].text ? blocks[1].text : SOURCE_LINE;
      goldenHtml =
        `<p>Tool <code>${escHtml(GOLDEN.tool)}</code> called with ` +
        `<code>${escHtml(JSON.stringify(GOLDEN.args || {}))}</code> when ` +
        `this page was generated:</p>\n<pre>${escHtml(main.slice(0, 4000))}</pre>\n` +
        `<p>${escHtml(src)}</p>`;
    } catch (e) {
      goldenHtml =
        `<p>The sample call (${escHtml(GOLDEN.tool)}) failed when this ` +
        `page was generated: ${escHtml(e.message)}</p>`;
    }
  }

  const receiptsHtml = RECEIPTS_ENABLED
    ? `<p>Receipts are enabled on this server: every tool result carries a ` +
      `<code>receipt_id</code> and <code>receipt_hash</code> in its metadata. ` +
      `Signing keys: <a href="/.well-known/receipt-keys.json">/.well-known/receipt-keys.json</a>. ` +
      `Verify a receipt you hold: POST to <code>/receipts/verify</code>. ` +
      `Look up one of your own receipts: GET <code>/receipts/{receipt_id}</code> ` +
      `with your fleet key.</p>`
    : `<p>Receipts are not enabled on this server.</p>`;

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escHtml(SEO_TITLE)}</title>
<meta name="description" content="${escHtml(SEO_DESCRIPTION)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://uk-companies-mcp.jzeichner.workers.dev/trust">
<script type="application/ld+json">${trustJsonLd()}</script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 52rem; padding: 0 1rem; line-height: 1.5; }
pre { background: #f4f4f4; padding: 1rem; overflow-x: auto; font-size: 0.85em; }
code { font-size: 0.95em; }
</style>
</head>
<body>
<h1>${escHtml(SERVER_INFO.title)}</h1>
<p>Trust page. Everything on this page is read from the live server or run live when the page is generated. Page generated at ${escHtml(new Date().toISOString())}.</p>

<h2>Server</h2>
<ul>
<li>Registry name: <code>${escHtml(REGISTRY_NAME)}</code></li>
<li>Server version: ${escHtml(SERVER_INFO.version)}. Fleet chassis: v1 fork.</li>
<li>MCP endpoint: <code>${escHtml(MCP_ENDPOINT)}</code></li>
<li>Health: <a href="/health">/health</a> (this page rendering means the server is up).</li>
<li>Server card: <a href="/server-card">/server-card</a>. Agent summary: <a href="/llms.txt">/llms.txt</a>.</li>
</ul>

<h2>Data</h2>
<p>${escHtml(SOURCE_LINE)}</p>
<pre>${escHtml(JSON.stringify(block, null, 2))}</pre>

<h2>Tools and worked examples</h2>
<ul>
${toolRows}
</ul>

<h2>Live sample result</h2>
${goldenHtml}

<h2>Privacy</h2>
<p><a href="/privacy">/privacy</a></p>

<h2>Receipts</h2>
${receiptsHtml}

<h2>Access</h2>
<p>Anonymous callers get ${ANON_DAILY_CAP} tool calls per day. A free API key raises the limit to ${KEYED_DAILY_CAP} per day. ${escHtml(FLEET_KEY_SENTENCE)} Sign up at <a href="${escHtml(KEY_SIGNUP_URL)}">${escHtml(KEY_SIGNUP_URL)}</a> and send the key as an Authorization: Bearer header.</p>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=120",
    },
  });
}

// ---------------------------------------------------------------------------
// HTTP entry
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

function withCors(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function jsonWithType(payload, contentType, extraHeaders) {
  return new Response(JSON.stringify(payload, null, 2), {
    headers: { "Content-Type": contentType, ...(extraHeaders || {}) },
  });
}

async function indexPayload(env) {
  return {
    name: `${SERVER_INFO.title} — MCP Server`,
    description: CARD_DESCRIPTION,
    mcp_endpoint: MCP_ENDPOINT,
    protocol: `MCP over Streamable HTTP (JSON-RPC 2.0), protocols ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`,
    tools: Object.keys(TOOLS),
    tier: `free: ${ANON_DAILY_CAP} anonymous tool calls/day, ${KEYED_DAILY_CAP}/day with a free API key`,
    server_card: `https://${"uk-companies-mcp.jzeichner.workers.dev"}/server-card`,
    ai_catalog: `https://${"uk-companies-mcp.jzeichner.workers.dev"}/.well-known/ai-catalog.json`,
    llms_txt: `https://${"uk-companies-mcp.jzeichner.workers.dev"}/llms.txt`,
    trust_page: `https://${"uk-companies-mcp.jzeichner.workers.dev"}/trust`,
    human_page: HUMAN_URL,
    data: await dataBlockSafe(env),
  };
}

export default {
  async fetch(request, env, cfCtx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method === "GET" && path === "/admin/tool-stats") {
      // Fleet admin gate: X-Admin-Secret must match the ADMIN_SECRET
      // worker secret. Fails closed when unset.
      const secret = request.headers.get("X-Admin-Secret") || "";
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET || !env.TOOL_STATS) {
        return withCors(Response.json({ error: "forbidden" }, { status: 403 }));
      }
      const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
      const res = await stub.fetch("https://tool-stats/read");
      const body = await res.json().catch(() => ({}));
      return withCors(Response.json({
        server: SERVER_INFO.name, version: SERVER_INFO.version, ...body,
      }));
    }
    if (request.method === "GET" && path === "/health") {
      return withCors(Response.json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version }));
    }
    if (request.method === "GET" && (path === "/server-card" || path === "/mcp/server-card")) {
      return withCors(jsonWithType(serverCard(), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/ai-catalog.json") {
      return withCors(jsonWithType(aiCatalog(), "application/ai-catalog+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/glama.json") {
      return withCors(jsonWithType(glamaJson(), "application/json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && (path === "/privacy" || path === "/privacy/")) {
      if (!PRIVACY) return withCors(new Response("privacy page not published for this server", { status: 404 }));
      return withCors(new Response(PRIVACY, {
        headers: { "Content-Type": "text/markdown; charset=utf-8" },
      }));
    }
    if (request.method === "GET" && path === "/robots.txt") {
      return withCors(new Response(robotsTxt(), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/sitemap.xml") {
      return withCors(new Response(sitemapXml(), {
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/.well-known/mcp/server-card.json") {
      return withCors(jsonWithType(serverCard(), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/llms.txt") {
      return withCors(new Response(llmsTxt(), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && (path === "/" || path === "/mcp")) {
      return withCors(Response.json(await indexPayload(env || {}), {
        headers: { "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/trust") {
      return withCors(await trustPage(env || {}));
    }
    if (request.method === "POST" && (path === "/" || path === "/mcp")) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip)) {
        return withCors(Response.json(rpcError(null, -32002, "rate limit exceeded (free tier)"), { status: 429 }));
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return withCors(Response.json(rpcError(null, -32700, "parse error"), { status: 400 }));
      }
      const ctx = {
        request,
        env: env || {},
        authCache: new Map(),
        waitUntil: cfCtx && typeof cfCtx.waitUntil === "function"
          ? cfCtx.waitUntil.bind(cfCtx) : null,
      };
      const messages = Array.isArray(body) ? body : [body];
      const responses = [];
      for (const msg of messages) {
        const out = await handleRpc(msg, env || {}, ctx);
        if (out) responses.push(out);
      }
      if (!responses.length) return withCors(new Response(null, { status: 202 }));
      return withCors(Response.json(Array.isArray(body) ? responses : responses[0]));
    }
    return withCors(Response.json({ error: "not found" }, { status: 404 }));
  },
};
