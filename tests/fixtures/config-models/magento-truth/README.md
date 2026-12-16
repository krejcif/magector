What Magento itself reads from this fixture — generated with `scripts/verify-magento/fixture-truth.php`
(Magento's readers and converters on the fixture's files) in Mage-OS 2.4.9 / PHP 8.3:

```bash
docker cp tests/fixtures/config-models <container>:/tmp/cm
docker cp scripts/verify-magento/fixture-truth.php <container>:/tmp/
for k in webapi graphql cron dbschema; do
  docker exec -u www-data -w /var/www/html <container> php /tmp/fixture-truth.php /var/www/html /tmp/cm $k \
    > tests/fixtures/config-models/magento-truth/$k.json
done
```

Regenerate after changing the fixture; `tests/config-models.test.js` compares Magector with these files.

The `/V1/acme/deep` route of `webapi.json` (module `Acme_Deep`, registered as `__DIR__ . '/src/Acme/Deep'`) was
added by hand, without a Magento container: `ComponentRegistrar::register()` takes the path as given,
so the readers see the module there. Regenerate all four files with the command above when a container
is at hand.
