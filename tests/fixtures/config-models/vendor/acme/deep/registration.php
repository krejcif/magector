<?php
// Registers the module three directories below this file (a src/<Vendor>/<Module> package layout)
use Magento\Framework\Component\ComponentRegistrar;

ComponentRegistrar::register(
    ComponentRegistrar::MODULE,
    'Acme_Deep',
    __DIR__ . '/src/Acme/Deep'
);
