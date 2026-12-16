<?php
declare(strict_types=1);

namespace Acme\Ext\Model;

use Acme\Core\Model\Manager;

class EditManager extends Manager
{
    public function updateByEdit(): string
    {
        return "edit";
    }
}
