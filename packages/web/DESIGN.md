# Quayline interface guide

The wallet uses a dark teal navigation rail on wide screens and a compact header on phones. Mint identifies the current section. Transaction outcomes use visible words as well as color.

| Element | Treatment |
| --- | --- |
| Navigation | Inky teal #102e38, active mint #84e5c9, Q mark from the shared SVG |
| Content | Off-white #f3f7f6, white reading surfaces, deep teal primary actions |
| Typography | Instrument Sans for controls, Space Grotesk for prominent headings, JetBrains Mono for amounts and addresses |
| Interaction | Two columns of task shortcuts, visible keyboard focus and a persistent input area |

Use the theme tokens in [base.css](src/styles/base.css). Respect light, dark and system preferences. The approval window must preserve the complete recipient and transfer units on small screens. Test at 390 and 1360 pixels, then enlarge text and verify that long addresses wrap without covering an action.
