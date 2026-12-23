/**
 * Components an automatic backup leaves out: what they hold is the app's data
 * held again, which another component's backup already carries and which the
 * component writes again by itself.
 *
 * A component is left out when its image matches `repotag` AND its
 * containerData matches `containerData`. Both, because one image can run in a
 * layout where its volume holds the data itself.
 */
module.exports = [
  {
    // The Flux-Shared-DB operator beside its own database component. /app/dumps
    // holds the operator's catch-up snapshots of that database: the database
    // component's backup carries the same data, and the operator writes a new
    // snapshot from the database whenever there is none. The bundled images run
    // the database inside the operator and also mount /app/db, so they do not
    // match and are backed up.
    id: 'shared-db-snapshots',
    repotag: /^runonflux\/shared-db(:|$)/i,
    containerData: /^([grs]:)?\/app\/dumps$/,
  },
];
