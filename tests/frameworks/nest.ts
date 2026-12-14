import "reflect-metadata";
import { NestFactory } from "@nestjs/core";
import {
    Body,
    Controller,
    Get,
    HttpCode,
    Inject,
    Injectable,
    Module,
    Param,
    Post,
    Query,
} from "@nestjs/common";

@Injectable()
class GreetingService {
    hello(id: string, q: string) {
        return { id, q };
    }
}

@Controller()
class Routes {
    constructor(@Inject(GreetingService) private readonly service: GreetingService) {}

    @Get("hello/:id")
    hello(@Param("id") id: string, @Query("q") q: string) {
        return this.service.hello(id, q);
    }

    @Post("echo")
    @HttpCode(200)
    echo(@Body() body: unknown) {
        return body;
    }
}

@Module({ controllers: [Routes], providers: [GreetingService] })
class AppModule {}

async function main() {
    const app = await NestFactory.create(AppModule, { abortOnError: false });
    const server = await app.listen(0, "127.0.0.1");
    console.log("READY", server.address().port);
}
main().catch((error) => {
    console.error(error.stack);
    process.exitCode = 1;
});
