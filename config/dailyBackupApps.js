/**
 * Flux apps sold by the hub that run images no marketplace template lists, so
 * that they are backed up daily like the rest of the hub.
 *
 * A version of a template's own image needs no rule: see
 * matchesMarketplaceApp. A rule is for another image, or for a product that has
 * no template. The app must be named as the hub names it (product followed by a
 * millisecond timestamp) and run exactly these images, in this order, at any tag
 * unless the rule names one.
 */
module.exports = [
  // WordPress is not in the marketplace: it has its own plans API.
  { product: 'wordpress', repositories: ['runonflux/wp-nginx', 'mysql', 'runonflux/shared-db'] },
  // The Windows build of the server, offered for pak and UE4SS mods.
  { product: 'palworld', repositories: ['runonflux/palworld-server-flux-wine'] },
  // Images servers were sold on before the current templates; they still run them.
  // Only those: an app once marked daily is never moved back.
  { product: 'terraria', repositories: ['ghcr.io/pryaxis/tshock'] },
  { product: 'windrose', repositories: ['indifferentbroccoli/windrose-server-docker'] },
  { product: 'enshrouded', repositories: ['sknnr/enshrouded-dedicated-server'] },
  { product: 'uptimekuma', repositories: ['louislam/uptime-kuma'] },
  { product: 'rustserver', repositories: ['pfeiffermax/rust-game-server'] },
  { product: 'rustserveroxide', repositories: ['pfeiffermax/rust-game-server'] },
  { product: 'rustserver', repositories: ['runonflux/rust-carbon-server'] },
  { product: 'rustserveroxide', repositories: ['runonflux/rust-carbon-server'] },
  { product: 'valheim', repositories: ['lloesche/valheim-server'] },
  { product: 'terraria', repositories: ['ryshe/terraria'] },
  { product: 'armareforger', repositories: ['ghcr.io/acemod/arma-reforger'] },
  { product: 'dragonwilds', repositories: ['indifferentbroccoli/runescape-dragonwilds-server-docker'] },
  { product: 'palworld', repositories: ['thijsvanloef/palworld-server-docker'] },
  { product: 'projectzomboid', repositories: ['danixu86/project-zomboid-dedicated-server'] },
  { product: 'vrising', repositories: ['trueosiris/vrising'] },
  { product: 'garrysmod', repositories: ['ich777/steamcmd:garrysmod'] },
  { product: 'corekeeper', repositories: ['ich777/steamcmd:corekeeper'] },
  { product: 'unturned', repositories: ['ich777/steamcmd:unturned'] },
];
